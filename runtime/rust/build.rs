use std::env;

fn main() {
    if env::var("CARGO_CFG_TARGET_FAMILY").as_deref() == Ok("wasm") {
        return;
    }
    for input in [
        "cxx/simdutf.cpp",
        "include/mal_simdutf.h",
        "../vendor/simdutf",
    ] {
        println!("cargo:rerun-if-changed={input}");
    }
    // Only the C codec entry points reference this archive member. Rust has
    // no references that would pull its dispatch tables into an unrelated link.
    cc::Build::new()
        .cpp(true)
        .cpp_link_stdlib(None)
        .std("c++17")
        .flag("-fno-exceptions")
        .flag("-fno-rtti")
        .flag("-fno-strict-aliasing")
        .file("cxx/simdutf.cpp")
        .compile("mal_simdutf");
}
