using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

internal static class FileDiagnostics
{
    internal const int SharedThreshold = 2000;

    // Run after all files in the assembly have semantic tokens.
    // Preserve file order for ErrorSummary, ignore project-wide diagnostics
    // without a source location, and release the lookup after this pass.
    internal static IEnumerable<Diagnostic> InFileOrder(CSharpCompilation compilation)
    {
        var errors = compilation.GetDiagnostics()
            .Where(d => d.Severity == DiagnosticSeverity.Error && d.Location.SourceTree != null)
            .ToLookup(d => d.Location.SourceTree!);
        foreach (var tree in compilation.SyntaxTrees)
            foreach (var error in errors[tree])
                yield return error;
    }
}
