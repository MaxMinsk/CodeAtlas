// One string table per snapshot, including all files written in a review delta.
// 0 = absent signature, 1 = inline string, 2 and up = prior string index + 2.
internal static class SnapshotHints
{
    internal sealed class Writer(BinaryWriter output)
    {
        private readonly Dictionary<string, int> strings = new(StringComparer.Ordinal);

        public void WriteFile(TypeHint[] hints)
        {
            output.Write7BitEncodedInt(hints.Length);
            foreach (var hint in hints)
            {
                WriteString(hint.Type);
                WriteString(hint.Signature);
            }
        }

        private void WriteString(string? text)
        {
            if (text == null) output.Write7BitEncodedInt(0);
            else if (strings.TryGetValue(text, out var id)) output.Write7BitEncodedInt(id);
            else
            {
                strings.Add(text, strings.Count + 2);
                output.Write7BitEncodedInt(1);
                output.Write(text);
            }
        }
    }

    internal sealed class Reader(BinaryReader input)
    {
        private readonly List<string> strings = [];

        public TypeHint[] ReadFile()
        {
            int count = input.Read7BitEncodedInt();
            if (count < 0) throw new InvalidDataException("Invalid type hint count.");
            if (count == 0) return [];
            var hints = new TypeHint[count];
            for (int i = 0; i < count; i++)
                hints[i] = new(ReadString() ?? throw new InvalidDataException("Missing hover type"), ReadString());
            return hints;
        }

        private string? ReadString()
        {
            int id = input.Read7BitEncodedInt();
            if (id == 0) return null;
            if (id == 1)
            {
                var text = input.ReadString();
                strings.Add(text);
                return text;
            }
            if (id < 2 || id - 2 >= strings.Count)
                throw new InvalidDataException("Invalid type hint string reference.");
            return strings[id - 2];
        }
    }
}
