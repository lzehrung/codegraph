using System.Reflection;
using System.Runtime.Loader;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

namespace CodegraphTruth;

static class Runtime
{
    // The sources are our generated programs, not corpus inputs. Each variant lives in
    // its own namespace, so unrelated edits can share a single emit and load.
    internal static string?[] Run(Source[][] programs)
    {
        var results = new string?[programs.Length];
        foreach (var chunk in Enumerable.Range(0, programs.Length).Chunk(128)) RunChunk(chunk);
        return results;

        void RunChunk(int[] indices)
        {
            if (indices.Length == 0) return;
            var trees = indices.SelectMany(i => programs[i].Select(source => CSharpSyntaxTree.ParseText(
                $"namespace Case{i} {{\n{source.Text}\n}}", path: $"{i}/{source.File}")));
            var compilation = CSharpCompilation.Create("Combinations", trees, Program.References,
                new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, allowUnsafe: true));
            using var stream = new MemoryStream();
            var emit = compilation.Emit(stream);
            if (!emit.Success)
            {
                var errors = emit.Diagnostics.Where(diagnostic => diagnostic.Severity == DiagnosticSeverity.Error).ToArray();
                if (errors.Any(diagnostic => diagnostic.Location.SourceTree is null))
                    throw new InvalidDataException(string.Join("\n", errors.Select(diagnostic => diagnostic.ToString())));
                var broken = errors.Select(diagnostic => int.Parse(diagnostic.Location.SourceTree!.FilePath.Split('/')[0])).ToHashSet();
                RunChunk(indices.Where(i => !broken.Contains(i)).ToArray());
                return;
            }
            stream.Position = 0;
            var context = new AssemblyLoadContext("combinations", isCollectible: true);
            try
            {
                var assembly = context.LoadFromStream(stream);
                var entries = assembly.GetTypes()
                    .Select(type => (type.Namespace, Entry: type.GetMethod("RunCase", BindingFlags.Public |
                        BindingFlags.Static | BindingFlags.DeclaredOnly)))
                    .Where(item => item.Entry is not null).ToDictionary(item => item.Namespace!, item => item.Entry!);
                foreach (var i in indices)
                {
                    if (!entries.TryGetValue($"Case{i}", out var entry)) continue;
                    try { results[i] = (string?)entry.Invoke(null, null); }
                    catch (TargetInvocationException) { results[i] = null; }
                }
            }
            finally { context.Unload(); }
        }
    }
}
