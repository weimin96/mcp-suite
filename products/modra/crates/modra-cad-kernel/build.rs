fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    if matches!(target_os.as_str(), "macos" | "linux") {
        let lib_dir = std::env::var("DEP_OCCT_CAPI_LIB_DIR")
            .expect("the OCCT bridge must publish its native library directory");
        // Applies to the CLI, integration tests and library tests alike, so the
        // requested module is also found when the crate is tested from a fresh target.
        println!("cargo:rustc-link-arg=-Wl,-rpath,{lib_dir}");
    }
}
