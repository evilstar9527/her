package org.example.companion;

public class RouteMemoryTest {
    public static void main(String[] args) {
        RouteMemory route=new RouteMemory();
        assert !route.enter("", "b");
        assert !route.enter("a", "");
        assert route.enter("a", "b");
        assert !route.enter("a", "c");
        assert route.enter("b", "c");
        assert !route.enter("c", "a");
        assert !route.enter("d", "d");
        assert new RouteMemory().enter("a", "b");
    }
}
