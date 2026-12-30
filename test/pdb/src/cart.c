__declspec(noinline) int item_price(volatile int *quantity) {
    return *quantity * 3;
}

// The #line directives name files the way the headers of a toolchain do, so --include-source meets them.
#line 10 "C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.22621.0\\um\\winbase.h"
__declspec(noinline) int windows_sdk(volatile int *value) { return *value + 1; }
#line 20 "C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Tools\\MSVC\\14.40.33807\\include\\vector"
__declspec(noinline) int msvc_header(volatile int *value) { return *value + 2; }
#line 30 "/rustc/0000000000000000000000000000000000000000/library\\core\\src\\panicking.rs"
__declspec(noinline) int rust_std(volatile int *value) { return *value + 4; }

#line 14 "C:\\src\\app\\cart.c"
int cart_total(volatile int *quantity) {
    return item_price(quantity) + windows_sdk(quantity) + msvc_header(quantity) + rust_std(quantity);
}
