package com.mymate.ade;

public final class BackgroundHealthTest {
    public static void main(String[] args) {
        BackgroundHealth health = new BackgroundHealth();
        assert health.age(10_000) == -1;
        assert !health.pulse(10_000);
        assert !health.pulse(25_000);
        health.reply(25_000, 10_000);
        assert health.age(30_000) == 15_000;
        health.reply(30_000, 15_000);
        assert health.age(30_000) == 15_000 : "A JS timer cannot create a fresh heartbeat";
        health.reply(40_000, -1);
        health.reply(50_000, 30_001);
        assert health.age(50_000) == 35_000;
        assert health.pulse(70_000);
        assert health.recentGap(75_000) == 45_000;
        assert health.recentGap(2_000_000) == 0;
        health.resetReply();
        assert health.age(2_000_000) == -1;
        assert BackgroundHealth.family("OnePlus", "OnePlus").equals("coloros");
        assert BackgroundHealth.family("Xiaomi", "POCO").equals("hyperos");
        assert BackgroundHealth.family("Google", "Pixel").equals("android");
        System.out.println("Android background health checks passed.");
    }
}
