using Microsoft.CodeAnalysis;

readonly record struct TypeHint(string Type, string? Signature);

// Hint IDs are one-based and local to one source file. A borrowed file needs
// no remapping, even if all the declaration IDs moved in the review.
sealed class TypeHints
{
    private static readonly SymbolDisplayFormat Display = SymbolDisplayFormat.MinimallyQualifiedFormat
        .WithMiscellaneousOptions(SymbolDisplayFormat.MinimallyQualifiedFormat.MiscellaneousOptions |
            SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier);
    private readonly Dictionary<string,string> strings = new(StringComparer.Ordinal);
    private readonly Dictionary<TypeHint,int> ids = [];
    // Do not retain Roslyn symbols or their compilations across files.
    private readonly Dictionary<ITypeSymbol,string> types = new(SymbolEqualityComparer.IncludeNullability);
    private readonly Dictionary<IMethodSymbol,string> methods = new(SymbolEqualityComparer.IncludeNullability);

    private string Share(string value)
    {
        if (strings.TryGetValue(value,out var shared)) return shared;
        return strings[value]=value;
    }

    public int Add(ISymbol? symbol, SymbolEntry? entry, bool isVar)
    {
        // Use the bound symbol, not OriginalDefinition. In particular, Select
        // and other reduced extension methods have already inferred TResult.
        var type = symbol switch
        {
            IMethodSymbol { MethodKind: MethodKind.Ordinary or MethodKind.ReducedExtension
                or MethodKind.LocalFunction or MethodKind.DelegateInvoke } m => m.ReturnType,
            ILocalSymbol local => local.Type,
            IParameterSymbol parameter => parameter.Type,
            IFieldSymbol field => field.Type,
            IPropertySymbol property => property.Type,
            IEventSymbol evt => evt.Type,
            ITypeSymbol inferred when isVar => inferred,
            _ => null
        };
        if (type == null || type.TypeKind == TypeKind.Error) return 0;
        if (!types.TryGetValue(type,out var text))
            types[type]=text=Share(type.ToDisplayString(Display));
        string? signature=null;
        // Source declarations already carry their signature. Only persist a
        // second signature when binding changes it, or the target is external.
        if (symbol is IMethodSymbol method && (entry==null || !ReferenceEquals(method,method.OriginalDefinition)))
        {
            if (!methods.TryGetValue(method,out signature))
                methods[method]=signature=Share(method.ToDisplayString(Display));
        }
        var hint=new TypeHint(text,signature);
        if (ids.TryGetValue(hint,out int id)) return id;
        return ids[hint]=ids.Count+1;
    }

    public TypeHint[] FinishFile()
    {
        if (ids.Count==0) return [];
        var hints=new TypeHint[ids.Count];
        foreach (var (hint,id) in ids) hints[id-1]=hint;
        ids.Clear();
        types.Clear();
        methods.Clear();
        return hints;
    }
}
