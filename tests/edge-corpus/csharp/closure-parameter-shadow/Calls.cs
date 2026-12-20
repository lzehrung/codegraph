class Calls {
    static int hit(int value) => value; // @def method=hit
    static void owner() {
        System.Func<System.Func<int, int>, int> implicitCallback = hit => { // @def closure=hit
            return hit(1); // @goto closure @not-ref method
        };
        System.Func<System.Func<int, int>, int> typedCallback = (System.Func<int, int> hit) => {
            return hit(2); // @not-ref method
        };
        System.Func<System.Func<int, int>, int> anonymousCallback = delegate(System.Func<int, int> hit) {
            return hit(3);
        };
        implicitCallback(x => x);
        typedCallback(x => x);
        anonymousCallback(x => x);
        hit(4); // @goto method @ref method
    }
}
