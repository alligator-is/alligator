//! TLS for QUIC: a throwaway certificate that nobody checks, and the group X25519MLKEM768, which
//! `rustls` has only with aws-lc-rs, made of `ml-kem` and the X25519 of `ring` (PLANUNG QU4).
use std::sync::Arc;

use alligator::identity::Profile;
use ml_kem::{B32, Decapsulate, DecapsulationKey768, EncapsulationKey768, Key, KeyExport, Seed};
use ring::agreement::{EphemeralPrivateKey, UnparsedPublicKey, X25519, agree_ephemeral};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{
    ActiveKeyExchange, CompletedKeyExchange, CryptoProvider, SharedSecret, SupportedKxGroup,
};
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error, NamedGroup, PeerMisbehaved, SignatureScheme};

const EK: usize = 1184;
const CT: usize = 1088;

fn random<const N: usize>() -> Result<[u8; N], Error> {
    let mut b = [0; N];
    getrandom::fill(&mut b).map_err(|_| Error::FailedToGetRandomBytes)?;
    Ok(b)
}

fn bad_share() -> Error {
    Error::PeerMisbehaved(PeerMisbehaved::InvalidKeyShare)
}

fn x25519_new() -> Result<(EphemeralPrivateKey, Vec<u8>), Error> {
    let key = EphemeralPrivateKey::generate(&X25519, &SystemRandom::new())
        .map_err(|_| Error::FailedToGetRandomBytes)?;
    let public = key.compute_public_key().map_err(|_| bad_share())?;
    Ok((key, public.as_ref().to_vec()))
}

fn x25519(key: EphemeralPrivateKey, peer: &[u8]) -> Result<Vec<u8>, Error> {
    agree_ephemeral(key, &UnparsedPublicKey::new(&X25519, peer), <[u8]>::to_vec)
        .map_err(|_| bad_share())
}

/// X25519MLKEM768: shares and secret are ML-KEM-768 first, then X25519.
#[derive(Debug)]
struct Hybrid;

struct HybridActive {
    dk: DecapsulationKey768,
    x: EphemeralPrivateKey,
    share: Vec<u8>,
}

impl SupportedKxGroup for Hybrid {
    fn start(&self) -> Result<Box<dyn ActiveKeyExchange>, Error> {
        let dk = DecapsulationKey768::from_seed(Seed::from(random::<64>()?));
        let (x, public) = x25519_new()?;
        let share = [dk.encapsulation_key().to_bytes().to_vec(), public].concat();
        Ok(Box::new(HybridActive { dk, x, share }))
    }

    fn start_and_complete(&self, peer: &[u8]) -> Result<CompletedKeyExchange, Error> {
        if peer.len() != EK + 32 {
            return Err(bad_share());
        }
        let bytes = Key::<EncapsulationKey768>::try_from(&peer[..EK]).map_err(|_| bad_share())?;
        let ek = EncapsulationKey768::new(&bytes).map_err(|_| bad_share())?;
        let (ct, ss) = ek.encapsulate_deterministic(&B32::from(random::<32>()?));
        let (x, public) = x25519_new()?;
        let secret = [ss.to_vec(), x25519(x, &peer[EK..])?].concat();
        Ok(CompletedKeyExchange {
            group: self.name(),
            pub_key: [ct.to_vec(), public].concat(),
            secret: SharedSecret::from(secret),
        })
    }

    fn name(&self) -> NamedGroup {
        NamedGroup::X25519MLKEM768
    }
}

impl ActiveKeyExchange for HybridActive {
    fn complete(self: Box<Self>, peer: &[u8]) -> Result<SharedSecret, Error> {
        if peer.len() != CT + 32 {
            return Err(bad_share());
        }
        let ss = self
            .dk
            .decapsulate_slice(&peer[..CT])
            .map_err(|_| bad_share())?;
        Ok(SharedSecret::from(
            [ss.to_vec(), x25519(self.x, &peer[CT..])?].concat(),
        ))
    }

    fn pub_key(&self) -> &[u8] {
        &self.share
    }

    fn group(&self) -> NamedGroup {
        NamedGroup::X25519MLKEM768
    }
}

fn provider(profile: Profile, groups: &str) -> Arc<CryptoProvider> {
    #[allow(deprecated)] // `ring` has no post-quantum group: that is what `Hybrid` is for
    let mut p = rustls::crypto::ring::default_provider();
    if profile == Profile::Pq && groups != "x25519" {
        p.kx_groups = vec![&Hybrid];
    } else {
        p.kx_groups.retain(|g| g.name() == NamedGroup::X25519);
    }
    Arc::new(p)
}

fn der(tag: u8, content: &[u8]) -> Vec<u8> {
    let n = content.len();
    let mut out = match n {
        0..=127 => vec![tag, n as u8],
        128..=255 => vec![tag, 0x81, n as u8],
        _ => vec![tag, 0x82, (n >> 8) as u8, n as u8],
    };
    out.extend_from_slice(content);
    out
}

/// A self-signed certificate: ECDSA P-256, serial number 1, no name, fixed dates.
pub fn certificate() -> (CertificateDer<'static>, PrivatePkcs8KeyDer<'static>) {
    const ECDSA_SHA256: &[u8] = &[
        0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02,
    ];
    const EC_P256: &[u8] = &[
        0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86,
        0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
    ];
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).expect("key");
    let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng)
        .expect("key");
    let bits = |b: &[u8]| der(0x03, &[&[0], b].concat());
    let dates = [der(0x17, b"000101000000Z"), der(0x18, b"99991231235959Z")].concat();
    let public = [EC_P256, &bits(key.public_key().as_ref())].concat();
    let tbs = der(
        0x30,
        &[
            &[0xa0, 0x03, 0x02, 0x01, 0x02, 0x02, 0x01, 0x01], // version 3, serial number 1
            ECDSA_SHA256,
            &der(0x30, &[]),
            &der(0x30, &dates),
            &der(0x30, &[]),
            &der(0x30, &public),
        ]
        .concat(),
    );
    let sig = key.sign(&rng, &tbs).expect("signature");
    let cert = der(0x30, &[&tbs, ECDSA_SHA256, &bits(sig.as_ref())].concat());
    (cert.into(), pkcs8.as_ref().to_vec().into())
}

/// Takes every certificate: the identity comes from Noise, bound to this TLS session.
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
        Err(Error::General("TLS 1.3 only".into()))
    }

    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls13_signature(
            msg,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

pub fn client_config(profile: Profile, alpn: &str, groups: &str) -> rustls::ClientConfig {
    let p = provider(profile, groups);
    let mut c = rustls::ClientConfig::builder_with_provider(p.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("TLS 1.3")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AnyCertificate(p)))
        .with_no_client_auth();
    c.alpn_protocols = vec![alpn.into()];
    c.enable_sni = false;
    c.resumption = rustls::client::Resumption::disabled();
    c
}

pub fn server_config(profile: Profile, alpn: &[&str]) -> rustls::ServerConfig {
    let (cert, key) = certificate();
    let mut c = rustls::ServerConfig::builder_with_provider(provider(profile, ""))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("TLS 1.3")
        .with_no_client_auth()
        .with_single_cert(vec![cert], key.into())
        .expect("certificate");
    c.alpn_protocols = alpn.iter().map(|a| a.as_bytes().to_vec()).collect();
    c.send_tls13_tickets = 0;
    c
}
