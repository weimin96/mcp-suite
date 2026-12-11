use std::io::{self, Write};

fn main() {
    let args = std::env::args().collect::<Vec<_>>();
    let result = modra_kernel::cli::run(&args, io::stdin().lock()).and_then(|bytes| {
        io::stdout()
            .write_all(&bytes)
            .map_err(|err| err.to_string())
    });
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
