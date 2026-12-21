// Decisions about completed revisions only. The scheduler owns the sessions,
// samples memory and the clock under its lock, and applies the resulting plan.
internal static class ReviewRetention
{
    private const long MiB = 1024 * 1024;

    internal readonly record struct Entry(string Sha, long Used, long ActiveUntil,
        bool Detached, bool HasIndex, bool Failed)
    {
        public bool Active(long now) => !Detached && ActiveUntil > now;
    }

    public static int Capacity(long managed, long available, int files, bool sharedOverlays, int limit)
    {
        // Even overlays sharing a single baseline must yield under hard pressure.
        if (available > 0 && managed >= Math.Max(256 * MiB, available / 2)) return 1;
        if (sharedOverlays) return limit;
        if (managed >= 1536 * MiB) return 1;
        if (managed >= 512 * MiB || (available > 0 && managed >= Math.Max(128 * MiB, available / 4))
            || files >= 20_000) return Math.Min(limit, 2);
        return limit;
    }

    public static IEnumerable<string> Evictions(Entry[] completed, string? source, long now, int capacity, int reserve)
    {
        // A comparison may keep its source alongside the target in a one-slot pool.
        if (source != null && completed.Any(s => s.Sha == source)) capacity = Math.Max(2, capacity);
        int excess = completed.Length + reserve - capacity;
        if (excess <= 0) return [];
        return completed.OrderBy(s => s.Sha == source).ThenBy(s => !s.Failed)
            .ThenBy(s => s.Active(now)).ThenBy(s => s.Used)
            .Take(excess).Select(s => s.Sha);
    }

    // Return the next point at which a speculative build can retry. A reader
    // touching a failed revision has no live index to protect.
    public static long? ReaderDelay(IEnumerable<Entry> completed, long now, int capacity)
    {
        long earliest = long.MaxValue;
        int readers = 0;
        foreach (var revision in completed)
        {
            if (!revision.HasIndex || !revision.Active(now)) continue;
            readers++;
            earliest = Math.Min(earliest, revision.ActiveUntil);
        }
        return readers >= capacity ? earliest - now : null;
    }
}
