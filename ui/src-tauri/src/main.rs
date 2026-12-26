// No console window for the app on Windows (release builds).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // the app never reads it, and no node or program it starts gets it (PLANUNG RA1)
    // SAFETY: at the very start, while there is only this thread.
    unsafe { std::env::remove_var("ALLIGATOR_PASSPHRASE") };
    alligator_ui::run();
}
