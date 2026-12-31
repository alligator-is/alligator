//! TLS 1.3 as the shell of QUIC (SPEC 3.2, PLANUNG QU4a, QU4c): QUIC does not go without. Nobody
//! checks the certificate and nothing relies on this encryption; who the other side is and what
//! stays secret comes from Noise, inside every stream (SPEC 5.5).
use std::sync::Arc;

use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use aws_lc_rs::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
use rustls::client::Resumption;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::server::NoServerSessionStorage;
use rustls::version::TLS13;
use rustls::{
    ClientConfig, DigitallySignedStruct, Error, NamedGroup, ServerConfig, SignatureScheme,
};

/// The name of the protocol inside QUIC (ALPN).
pub const QUIC_ALPN: &[u8] = b"alligator/2";

/// Before its first random number aws-lc gathers randomness of its own, once in each process, which takes
/// 30 ms and more. A node that only dials does so in the background when it starts, instead of during its
/// first connection (VA2); one that listens needs it for its certificate anyway.
pub(crate) fn prepare_quic_tls() {
    let first = || SystemRandom::new().fill(&mut [0; 1]);
    std::thread::Builder::new().spawn(first).ok(); // without it the first connection does it
}

/// X25519 in both profiles: `pq` comes from Noise, a second ML-KEM here would only cost bytes.
fn provider() -> Arc<CryptoProvider> {
    let mut p = rustls::crypto::aws_lc_rs::default_provider();
    p.kx_groups.retain(|g| g.name() == NamedGroup::X25519);
    Arc::new(p)
}

/// One element of the encoding of a certificate (DER).
fn der(tag: u8, content: &[&[u8]]) -> Vec<u8> {
    let content = content.concat();
    let n = content.len();
    let mut out = match n {
        0..=127 => vec![tag, n as u8],
        128..=255 => vec![tag, 0x81, n as u8],
        _ => vec![tag, 0x82, (n >> 8) as u8, n as u8],
    };
    out.extend_from_slice(&content);
    out
}

/// A new certificate that says nothing: ECDSA P-256, signed by itself, serial number 1, no name, the
/// same dates for every node.
fn throwaway_certificate() -> Result<(CertificateDer<'static>, PrivatePkcs8KeyDer<'static>), Error>
{
    const ECDSA_SHA256: &[u8] = &[
        0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02,
    ];
    const EC_P256: &[u8] = &[
        0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86,
        0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
    ];
    const VERSION_3_SERIAL_1: &[u8] = &[0xa0, 0x03, 0x02, 0x01, 0x02, 0x02, 0x01, 0x01];
    let failed = |_| Error::General("no certificate for QUIC".into());
    let rng = SystemRandom::new();
    let pkcs8 =
        EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).map_err(failed)?;
    let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref())
        .map_err(|_| Error::General("no certificate for QUIC".into()))?;
    let bits = |b: &[u8]| der(0x03, &[&[0], b]);
    let no_name = der(0x30, &[]);
    let dates = der(
        0x30,
        &[
            &der(0x17, &[b"000101000000Z"]),
            &der(0x18, &[b"99991231235959Z"]),
        ],
    );
    let public = der(0x30, &[EC_P256, &bits(key.public_key().as_ref())]);
    let content = [
        VERSION_3_SERIAL_1,
        ECDSA_SHA256,
        &no_name,
        &dates,
        &no_name,
        &public,
    ];
    let signed = der(0x30, &content);
    let signature = key.sign(&rng, &signed).map_err(failed)?;
    let cert = der(0x30, &[&signed, ECDSA_SHA256, &bits(signature.as_ref())]);
    Ok((cert.into(), pkcs8.as_ref().to_vec().into()))
}

/// Takes every certificate: the identity comes from Noise.
#[derive(Debug)]
struct AnyCertificate(Arc<CryptoProvider>);

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        Err(Error::General("QUIC has only TLS 1.3".into()))
    }

    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        let algorithms = &self.0.signature_verification_algorithms;
        rustls::crypto::verify_tls13_signature(msg, cert, dss, algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// TLS of the side that dials: no name, no resumption and so no 0-RTT, whose data could be repeated.
pub fn quic_client_tls() -> Result<ClientConfig, Error> {
    let p = provider();
    let mut c = ClientConfig::builder_with_provider(p.clone())
        .with_protocol_versions(&[&TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AnyCertificate(p)))
        .with_no_client_auth();
    c.alpn_protocols = vec![QUIC_ALPN.to_vec()];
    c.enable_sni = false;
    c.resumption = Resumption::disabled();
    Ok(c)
}

/// TLS of the side that listens, with a certificate of its own for each start.
pub fn quic_server_tls() -> Result<ServerConfig, Error> {
    let (cert, key) = throwaway_certificate()?;
    let mut c = ServerConfig::builder_with_provider(provider())
        .with_protocol_versions(&[&TLS13])?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key.into())?;
    c.alpn_protocols = vec![QUIC_ALPN.to_vec()];
    c.session_storage = Arc::new(NoServerSessionStorage {});
    c.send_tls13_tickets = 0;
    Ok(c)
}
