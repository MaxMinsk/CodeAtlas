sealed partial class CodeIndex
{
    private void UpdateTextIndex(CodeIndex previous, HashSet<string> changed)
    {
        if(overlay!=null)
        {
            // Leave all primary posting lists immutable. Merge just the candidate
            // list for the requested query, excluding changed and deleted files.
            for(int id=0;id<files.Count;id++)
                if(changed.Contains(files[id].Path))IndexText(files[id],id);
            overlay.ChangedText=changed;
            return;
        }
        var unchangedIds = new Dictionary<string,int>(files.Count,StringComparer.Ordinal);
        for (int id = 0; id < files.Count; id++)
        {
            var file = files[id];
            if (!changed.Contains(file.Path))
            {
                unchangedIds.Add(file.Path,id);
                continue;
            }

            foreach (var row in file.Lines)
            for (int column = 0; column+2 < row.Length; column++)
            {
                var key = Key(row,column);
                if (!grams.TryGetValue(key,out var ids)) grams[key] = ids = [];
                if (ids.Count == 0 || ids[^1] != id) ids.Add(id);
            }
        }

        var remapped = new int[previous.files.Count];
        int firstRemapped = remapped.Length;
        for (int oldId = 0; oldId < remapped.Length; oldId++)
        {
            int id = unchangedIds.GetValueOrDefault(previous.files[oldId].Path,-1);
            remapped[oldId] = id;
            if (id != oldId && firstRemapped == remapped.Length) firstRemapped = oldId;
        }

        grams.EnsureCapacity(previous.grams.Count);
        foreach (var (key, previousIds) in previous.grams)
        {
            if (previousIds.Count == 0) continue;
            grams.TryGetValue(key,out var addedIds);
            if (addedIds == null && (previousIds[^1] < firstRemapped || previousIds.All(id=>remapped[id] == id)))
            {
                // Published postings are read-only. Reuse them when every file ID still matches.
                grams.Add(key,previousIds);
                continue;
            }

            var merged = MergePostings(previousIds,remapped,addedIds);
            if (merged.Count > 0) grams[key] = merged;
        }
    }

    private static List<int> MergePostings(List<int> previousIds, int[] remapped, List<int>? addedIds)
    {
        // Both file lists follow Git tree order, so the remapped surviving IDs are still sorted.
        var merged = new List<int>();
        int nextAdded = 0, addedCount = addedIds?.Count ?? 0;
        foreach (int oldId in previousIds)
        {
            int id = remapped[oldId];
            if (id < 0) continue;
            while (nextAdded < addedCount && addedIds![nextAdded] < id)
                merged.Add(addedIds![nextAdded++]);
            merged.Add(id);
        }
        while (nextAdded < addedCount)
            merged.Add(addedIds![nextAdded++]);
        return merged;
    }
}
