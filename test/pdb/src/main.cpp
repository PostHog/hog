extern "C" int cart_total(volatile int *quantity);

namespace app {
struct Checkout {
    __declspec(noinline) int run(volatile int *quantity) { return cart_total(quantity) + 5; }
};
}

extern "C" int mainCRTStartup() {
    volatile int quantity = 2;
    app::Checkout checkout;
    return checkout.run(&quantity);
}
