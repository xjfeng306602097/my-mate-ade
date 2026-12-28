package com.mymate.ade;

public final class AlertReceiptsTest {
    static void run() {
        String a = "ade_" + "a".repeat(64), b = "ade_" + "b".repeat(64);
        String first = a + ":12:awaiting_review", second = b + ":14:awaiting_review";
        AlertReceipts visible = new AlertReceipts(null);
        assert visible.update(new String[]{first}) == 0;
        assert visible.accept(a + ":12:approval");
        assert !visible.encode().contains(a);
        // The service and activity reopen independent instances of one host's ledger.
        AlertReceipts service = new AlertReceipts(visible.encode());
        assert !service.accept(a + ":12:approval");
        // Upgrade with a pending 0.8.8 receipt. A rename, process restart or
        // foreground handoff keeps the same key, another attempt gets a new one.
        assert service.update(new String[]{AlertReceipts.reviewKey(a, 12)}) == AlertReceipts.UNCHANGED;
        AlertReceipts reopened = new AlertReceipts(service.encode());
        assert reopened.update(new String[0]) == AlertReceipts.RESOLVED;
        assert reopened.update(new String[]{AlertReceipts.reviewKey(a, 12)}) == AlertReceipts.RESOLVED;
        assert reopened.update(new String[]{AlertReceipts.reviewKey(a, 19)}) == 0;
        assert new AlertReceipts(reopened.encode()).update(new String[]{AlertReceipts.reviewKey(a, 19)}) == AlertReceipts.UNCHANGED;
        assert service.update(new String[]{first, second}) == 1;
        assert service.update(new String[]{second, first}) == AlertReceipts.UNCHANGED;
        assert service.update(new String[]{second}) == AlertReceipts.RESOLVED;
        AlertReceipts resumed = new AlertReceipts(service.encode());
        assert resumed.update(new String[]{second}) == AlertReceipts.UNCHANGED;
        assert resumed.update(new String[]{b + ":15:awaiting_review"}) == 0;
        assert resumed.update(new String[0]) == AlertReceipts.RESOLVED;
        assert new AlertReceipts(resumed.encode()).update(new String[0]) == AlertReceipts.UNCHANGED;
        assert new AlertReceipts(null).update(new String[]{first}) == 0;
        for (int i = 0; i < 300; i++) resumed.accept(a + ":" + i + ":complete");
        assert resumed.encode().length() < 12000;
        assert !new AlertReceipts(resumed.encode()).accept(a + ":299:complete");
        // Multi-host isolation & dedup across Host A <-> Host B switches and reconnects:
        AlertReceipts hostA = new AlertReceipts(null);
        AlertReceipts hostB = new AlertReceipts(null);
        String approvalA = "host-a:" + a + ":7:approval";
        String approvalB = "host-b:" + b + ":7:approval";
        assert hostA.accept(approvalA);
        assert hostB.accept(approvalB);
        // Switching back to Host A and replaying reconnect backfill must NOT re-alert Host A
        AlertReceipts hostAReconnected = new AlertReceipts(hostA.encode());
        assert !hostAReconnected.accept(approvalA);
        assert hostAReconnected.accept("host-a:" + a + ":8:approval");
        // Host B's ledger stays completely independent of Host A's updates
        AlertReceipts hostBReconnected = new AlertReceipts(hostB.encode());
        assert !hostBReconnected.accept(approvalB);
        AlertReceipts handoff = new AlertReceipts(null);
        assert !handoff.observe(a, 5, 1);
        assert !handoff.encode().contains(a);
        AlertReceipts afterLock = new AlertReceipts(handoff.encode());
        assert !afterLock.observe(b, 4, 2); // No historical completion flood.
        assert !afterLock.observe(a, 4, 2); // Stale board.
        assert afterLock.observe(a, 6, 2);
        AlertReceipts afterUnlock = new AlertReceipts(afterLock.encode());
        assert !afterUnlock.observe(a, 5, 1);
        assert !afterUnlock.observe(a, 6, 2);
        assert !afterUnlock.accept(a + ":6:complete");
        assert !afterUnlock.observe(a, 7, 1);
        assert !afterUnlock.observe(a, 8, 0); // An aborted run isn't a completion.
        assert !afterUnlock.observe(a, 9, 2);
        assert !afterUnlock.observe(a, 10, 1);
        assert afterUnlock.observe(a, 11, 2);
        assert !afterUnlock.observe(a, 12, 1);
        afterUnlock.resetActivity();
        assert !afterUnlock.observe(a, 13, 2);
        System.out.println("Android notification receipts passed (handoff, restart, multi-host isolation, new revision, silent resolution).");
    }
}
