using Entry = ReviewRetention.Entry;

static class ReviewPolicyTests
{
    public static void Run()
    {
        Capacity();
        Evictions();
        ReaderLeases();
        Console.WriteLine("PASS review capacity, protected comparisons, eviction order and reader leases");
    }

    private static void Check(bool condition, string reason)
    {
        if (!condition) throw new InvalidOperationException(reason);
    }

    private static void Capacity()
    {
        const long mib = 1024 * 1024;
        static int Slots(long used, long available = 0, int files = 0, bool shared = false, int limit = 3) =>
            ReviewRetention.Capacity(used, available, files, shared, limit);

        Check(Slots(512 * mib - 1, files: 19_999) == 3 && Slots(0, files: 20_000) == 2,
            "Large primary threshold changed");
        Check(Slots(512 * mib) == 2 && Slots(1536 * mib - 1) == 2 && Slots(1536 * mib) == 1,
            "Incorrect fallback for unknown host memory");
        Check(Slots(128 * mib - 1, 128 * mib) == 3 && Slots(128 * mib, 128 * mib) == 2 &&
            Slots(256 * mib, 128 * mib) == 1, "Small host memory floors changed");
        Check(Slots(256 * mib - 1, 1024 * mib) == 3 && Slots(256 * mib, 1024 * mib) == 2,
            "Quarter-memory threshold changed");
        Check(Slots(2048 * mib - 1, 4096 * mib, 30_000, shared: true) == 3 &&
            Slots(2048 * mib, 4096 * mib, 30_000, shared: true) == 1, "Overlay pressure threshold changed");
        Check(Slots(0, shared: true, limit: 1) == 1 && Slots(0, limit: 2) == 2 &&
            Slots(1536 * mib, limit: 2) == 1, "Configured cap must only reduce capacity");
    }

    private static readonly Entry Reader = new("reader", 1, 120, false, true, false);
    private static readonly Entry Expired = new("expired", 3, 100, false, true, false);
    private static readonly Entry Detached = new("detached", 2, 130, true, true, false);
    private static readonly Entry Failed = new("failed", 4, 110, false, false, true);

    private static void Evictions()
    {
        var victims = ReviewRetention.Evictions([Reader, Expired, Failed, Detached], null, 100, 1, 0);
        Check(victims.SequenceEqual(["failed", "detached", "expired"]),
            "Prefer failures, then inactive revisions in last-use order");
        Check(!ReviewRetention.Evictions([Reader, Expired], "expired", 100, 1, 0).Any(),
            "One-slot comparison lost its source");
        Check(ReviewRetention.Evictions([Reader, Expired], "expired", 100, 1, 1).SequenceEqual(["reader"]),
            "Pre-build reservation evicted the comparison source");
        Check(ReviewRetention.Evictions([Reader, Expired], "missing", 100, 1, 0).SequenceEqual(["expired"]),
            "A missing source must not increase capacity");
        Check(!ReviewRetention.Evictions([], null, 100, 1, 1).Any(), "Empty reservation evicted a revision");
    }

    private static void ReaderLeases()
    {
        Check(ReviewRetention.ReaderDelay([Expired, Detached, Failed], 100, 1) == null,
            "Inactive viewers or failed sessions blocked the queue");
        Check(ReviewRetention.ReaderDelay([Reader], 100, 2) == null, "Unused slots should allow warming");
        var second = Reader with { Sha = "second", ActiveUntil = 105 };
        Check(ReviewRetention.ReaderDelay([Reader, second, Failed], 100, 2) == 5,
            "Queue must wake at the earliest protected expiry");
        Check(ReviewRetention.ReaderDelay([Reader, second], 105, 2) == null,
            "Expired lease still blocks a waiting job");
    }
}
