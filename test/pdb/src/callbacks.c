static int on_open(volatile int *event) { return *event + 1; }
static int on_close(volatile int *event) { return *event + 2; }

__declspec(dllexport) int (*const callbacks[])(volatile int *) = {on_open, on_close};
