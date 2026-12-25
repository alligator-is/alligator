//! The app in the terminal: my-app [--data <folder>] [<invitation>]. A window would take the
//! place of this file; app.rs and methods.rs stay.

mod app;
mod methods;

use alligator::Value;
use alligator::run::stop_node;
use app::{Outcome, call_service, data_dir, has_joined, join_network, start_app};
use std::io::Write;
use std::path::PathBuf;

/// The method the app calls at the service, by its name.
const METHOD: &str = "my-service.hello";

#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

/// The options: the data folder and the invitation, both if given.
fn options() -> (Option<PathBuf>, Option<String>) {
    let (mut data, mut invitation) = (None, None);
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--data" {
            data = args.next().map(PathBuf::from);
        } else {
            invitation = Some(a);
        }
    }
    (data, invitation)
}

fn ask_invitation() -> Outcome<String> {
    print!("Invitation (ali1…): ");
    std::io::stdout().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(line.trim().into())
}

async fn run() -> Outcome<()> {
    let (data, mut invitation) = options();
    let dir = match data {
        Some(d) => d,
        None => data_dir()?,
    };
    if invitation.is_none() && !has_joined(&dir) {
        invitation = Some(ask_invitation()?);
    }
    if let Some(i) = invitation {
        println!("Joining …");
        join_network(&dir, &i).await?;
        println!("Joined. From now on the app starts without the invitation.");
    }
    let app = start_app(&dir).await?;
    println!("App {} is running. Stop it with Ctrl+C.", app.node.peer);
    println!("Its data is in {}", dir.display());

    let answer = call_service(&app, METHOD, vec![Value::Text("Anna".into())]).await;
    let stop = stop_signal();
    match answer {
        Ok(answer) => println!("The service answers: {answer:?}"),
        Err(e) => eprintln!("{METHOD}: {e}"),
    }
    stop.await;
    stop_node(&app.node).await;
    Ok(())
}

/// Ctrl+C, on Linux and macOS also SIGTERM; counts from this call on, not only once it is awaited.
fn stop_signal() -> impl Future<Output = ()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut int = signal(SignalKind::interrupt()).expect("signal handler");
        let mut term = signal(SignalKind::terminate()).expect("signal handler");
        async move {
            tokio::select! {
                _ = int.recv() => {}
                _ = term.recv() => {}
            }
        }
    }
    #[cfg(windows)]
    {
        let mut int = tokio::signal::windows::ctrl_c().expect("signal handler");
        async move {
            int.recv().await;
        }
    }
}
