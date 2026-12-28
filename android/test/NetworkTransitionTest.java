package com.mymate.ade;

public final class NetworkTransitionTest {
    public static void main(String[] args) {
        NetworkTransition state = new NetworkTransition();
        assert !state.available(10);
        assert !state.changed(10,1);
        assert !state.changed(10,1);
        assert state.changed(10,9);
        assert state.available(11);
        assert !state.lost(10);
        assert !state.changed(10,2);
        assert !state.changed(11,10);
        for (long i=11; i<111; i++) {
            assert state.lost(i);
            assert !state.lost(i);
            assert state.available(i);
            assert !state.available(i);
            assert !state.changed(i,2);
            assert state.changed(i,10);
            assert state.available(i+1);
            assert !state.lost(i);
            assert !state.changed(i,1);
        }
        System.out.println("Android default network transitions: 100 reconnect, validation and stale callback cycles passed.");
    }
}
