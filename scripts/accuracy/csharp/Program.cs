using System.Globalization;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Text;

namespace CodegraphTruth;

record Source(string File, string Text);
record View(string[] Defines, string[] Usings, string[] OtherDefines, string Language = "14",
    bool Nullable = false, bool Exe = false, bool MissingInputs = false);
record Input(string Id, Source[] Sources, View View, Rename[][]? Renames);
record Request(string Action, Input[]? Projects, Source[][]? Programs);
record Offset(int File, int Start);
record Site(int[] At, string Name, string Role, int[][] Targets, int[][] Alternates,
    string? Reason, bool Unknown, bool RefusalOk, int[][] OptionalTargets);
record Collect(Site[] Sites, Problem[] Diagnostics, int[][] ConditionalChanges, string[] Kinds);
record Problem(string Id, string File, int[]? At, string Message);
record Edit(int[] Start, int[] End, string Before, string After);
record Rename(int[] At, string Name, string Next, Edit[] Edits);
record Verdict(string Result, string? Why = null, Problem[]? Errors = null, int[]? At = null);

static class Program
{
    internal static readonly MetadataReference[] References = Directory
        .EnumerateDirectories("/usr/share/dotnet/packs/Microsoft.NETCore.App.Ref", "10.*")
        .SelectMany(dir => Directory.EnumerateFiles(Path.Combine(dir, "ref/net10.0"), "*.dll"))
        .Order(StringComparer.Ordinal).Select(file => (MetadataReference)MetadataReference.CreateFromFile(file)).ToArray();
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    // Every kind of node that the compiler can make, directives among them.
    static readonly string[] Kinds = Enum.GetValues<SyntaxKind>()
        .Where(kind => kind is not (SyntaxKind.None or SyntaxKind.List) && !SyntaxFacts.IsAnyToken(kind) &&
            (SyntaxFacts.IsPreprocessorDirective(kind) || !SyntaxFacts.IsTrivia(kind)))
        .Select(kind => kind.ToString()).ToArray();

    static void Main(string[] args)
    {
        var request = JsonSerializer.Deserialize<Request>(File.ReadAllText(args.Single()), Json)!;
        object result = request.Action switch
        {
            "collect" => request.Projects!.Select(input => new Project(input).Collect()).ToArray(),
            "rename" => request.Projects!.Select(input => new Project(input).Check()).ToArray(),
            "test" => new
            {
                collect = request.Projects!.Select(input => new Project(input).Collect()).ToArray(),
                renames = request.Projects!.Where(input => input.Renames is not null).Select(input => new Project(input).Check()).ToArray(),
                runtime = request.Programs is null ? null : Runtime.Run(request.Programs),
            },
            "run" => Runtime.Run(request.Programs!),
            _ => throw new InvalidDataException($"Unknown judge request: {request.Action}"),
        };
        JsonSerializer.Serialize(Console.OpenStandardOutput(), new
        {
            roslyn = typeof(CSharpCompilation).Assembly.GetName().Version!.ToString(), kinds = Kinds, result,
        }, Json);
    }
}

sealed partial class Project
{
    readonly Input input;
    readonly SyntaxTree[] trees;
    readonly CSharpCompilation compilation;
    readonly CSharpParseOptions options;
    readonly Dictionary<string, int> files;

    internal Project(Input input)
    {
        this.input = input;
        files = input.Sources.Select((source, index) => (source.File, index)).ToDictionary();
        if (Program.References.Length == 0) throw new FileNotFoundException("Missing .NET 10 reference assemblies.");
        if (!LanguageVersionFacts.TryParse(input.View.Language, out var language))
            throw new InvalidDataException($"Unknown C# language version: {input.View.Language}");
        options = new CSharpParseOptions(language, DocumentationMode.Diagnose, preprocessorSymbols: input.View.Defines);
        trees = input.Sources.Select(source => CSharpSyntaxTree.ParseText(source.Text, options, source.File)).ToArray();
        var all = trees.AsEnumerable();
        if (input.View.Usings.Length != 0)
            all = all.Append(CSharpSyntaxTree.ParseText(string.Join('\n', input.View.Usings), options, "<sdk-usings>"));
        compilation = CSharpCompilation.Create(input.Id, all, Program.References, new CSharpCompilationOptions(
            input.View.Exe ? OutputKind.ConsoleApplication : OutputKind.DynamicallyLinkedLibrary,
            allowUnsafe: true, concurrentBuild: false,
            nullableContextOptions: input.View.Nullable ? NullableContextOptions.Enable : NullableContextOptions.Disable));
    }

    internal Collect Collect()
    {
        var read = new BindingReader(compilation, trees, files);
        var rows = read.Read().ToDictionary(row => row.Place);
        var parse = options.WithPreprocessorSymbols(input.View.OtherDefines);
        var alternateTrees = trees.Select(tree => tree.GetRoot().DescendantTrivia().Any(trivia => trivia.IsDirective)
            ? CSharpSyntaxTree.ParseText(tree.GetText(), parse, tree.FilePath)
            : tree).ToArray();
        var alternate = ConditionalSites(alternateTrees).ToDictionary();
        var active = ConditionalSites(trees).ToDictionary();
        var inactive = alternate.Keys.Where(place => !rows.ContainsKey(place)).ToArray();
        var activeOnly = active.Keys.Except(alternate.Keys).ToArray();
        foreach (var place in inactive)
            rows.Add(place, new Binding(place, alternate[place], "inactive", null, "other-symbol-set"));
        var conditionalChanges = inactive.Concat(activeOnly);
        // The alternate fixture builds use the same framework. For a different
        // corpus target framework, report changed source membership only.
        if (!input.View.MissingInputs && (inactive.Length != 0 || activeOnly.Length != 0))
        {
            var other = compilation.RemoveAllSyntaxTrees().AddSyntaxTrees(alternateTrees)
                .AddSyntaxTrees(compilation.SyntaxTrees.Skip(trees.Length));
            var reader = new BindingReader(other, alternateTrees, files);
            conditionalChanges = conditionalChanges.Concat(reader.Read().Where(row =>
                rows.TryGetValue(row.Place, out var previous) && previous.Symbol is not null && row.Symbol is not null &&
                Key(read, previous.Symbol, Original) != Key(reader, row.Symbol, Original)).Select(row => row.Place));
        }
        return new Collect(rows.Values.OrderBy(row => row.Place.File).ThenBy(row => row.Place.Start).Select(row =>
        {
            int[][] Positions(IEnumerable<Offset> locations) => locations.Select(place => Position(trees, place)).ToArray();
            var targets = read.Anchors(row.Symbol);
            var alternates = row.Alternates.SelectMany(read.Anchors).Except(targets).Distinct().ToArray();
            var reason = row.Reason;
            if (targets.Length == 0 && reason is null) reason = row.Symbol is null ? "unresolved" : "outside";
            if (reason == "unresolved" && input.View.MissingInputs) reason = "unresolved-or-missing-input";
            var optional = row.OptionalAlternates.SelectMany(read.Anchors).Except(targets);
            if (row.Role is "implicit" or "inferred-type") optional = optional.Concat(targets);
            return new Site(Position(trees, row.Place), row.Name, row.Role, Positions(targets), Positions(alternates),
                reason, row.Symbol is null && reason is not ("language" or "preprocessor"), row.Role == "implicit",
                Positions(optional.Distinct()));
        }).ToArray(), Diagnostics(compilation).Select(diagnostic => ProblemOf(diagnostic, trees)).ToArray(),
            conditionalChanges.Distinct().OrderBy(place => place.File).ThenBy(place => place.Start)
                .Select(place => Position(trees, place)).ToArray(),
            trees.SelectMany(tree => tree.GetRoot().DescendantNodesAndSelf(descendIntoTrivia: true))
                .Select(node => node.Kind().ToString()).Distinct().ToArray());
    }

    static IEnumerable<KeyValuePair<Offset, string>> ConditionalSites(SyntaxTree[] versions)
    {
        for (var file = 0; file < versions.Length; file++)
        {
            var tree = versions[file];
            if (!tree.GetRoot().DescendantTrivia().Any(trivia => trivia.IsDirective)) continue;
            foreach (var token in tree.GetRoot().DescendantTokens(descendIntoTrivia: true))
                if (BindingReader.IsNameToken(token))
                    yield return KeyValuePair.Create(new Offset(file, token.SpanStart), token.ValueText);
        }
    }

    static Diagnostic[] Diagnostics(CSharpCompilation project) => project.GetDiagnostics()
        .Where(diagnostic => diagnostic.Severity == DiagnosticSeverity.Error || diagnostic.Id is "CS0108" or "CS0114")
        .OrderBy(diagnostic => diagnostic.Location.SourceTree?.FilePath, StringComparer.Ordinal)
        .ThenBy(diagnostic => diagnostic.Location.SourceSpan.Start).ThenBy(diagnostic => diagnostic.Id, StringComparer.Ordinal).ToArray();

    Problem ProblemOf(Diagnostic diagnostic, SyntaxTree[] versions)
    {
        var location = diagnostic.Location;
        var file = location.SourceTree?.FilePath ?? "<compilation>";
        var at = files.TryGetValue(file, out var index) ? Position(versions, new Offset(index, location.SourceSpan.Start)) : null;
        return new Problem(diagnostic.Id, file, at, diagnostic.GetMessage(CultureInfo.InvariantCulture));
    }

    internal static int[] Position(SyntaxTree[] versions, Offset offset)
    {
        var pos = versions[offset.File].GetText().Lines.GetLinePosition(offset.Start);
        return [offset.File, pos.Line + 1, pos.Character + 1];
    }

    static Offset Locate(SyntaxTree[] versions, int[] at)
    {
        if (at.Length != 3 || at[0] < 0 || at[0] >= versions.Length || at[1] <= 0 || at[2] <= 0)
            throw new InvalidDataException("Position is outside the compilation.");
        var lines = versions[at[0]].GetText().Lines;
        if (at[1] > lines.Count || at[2] - 1 > lines[at[1] - 1].Span.Length)
            throw new InvalidDataException("Invalid line or column.");
        return new Offset(at[0], lines[at[1] - 1].Start + at[2] - 1);
    }
}
