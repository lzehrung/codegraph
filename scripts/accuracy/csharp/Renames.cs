using System.Globalization;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Text;

namespace CodegraphTruth;

sealed partial class Project
{
    internal Verdict[][] Check()
    {
        var reader = new BindingReader(compilation, trees, files);
        var before = reader.Read().ToArray();
        var expected = before.Where(row => row.Symbol is not null)
            .Select(row => (row.Place, row.Role, Key(reader, row.Symbol!, Original))).ToArray();
        var unknown = before.Where(row => row.Symbol is null && row.Reason is not ("language" or "preprocessor"))
            .Select(row => row.Name).ToHashSet(StringComparer.Ordinal);
        var contracts = Contracts(reader, before, Original);
        var told = Diagnostics(compilation).ToArray();
        var diagnostics = told.Select(diagnostic => DiagnosticKey(diagnostic, Original)).ToLookup(key => key);
        var broken = told.Where(diagnostic => diagnostic.Severity == DiagnosticSeverity.Error)
            .Select(diagnostic => PlaceOf(diagnostic, Original)).ToHashSet();
        var results = new Verdict[input.Renames!.Length][];
        // Each request is applied by itself. Compilation snapshots share the unedited syntax trees.
        Parallel.For(0, results.Length, new ParallelOptions { MaxDegreeOfParallelism = 2 }, i =>
        {
            results[i] = input.Renames[i].Select(rename => CheckOne(rename, expected, unknown, contracts, diagnostics, broken)).ToArray();
        });
        return results;
    }

    static Offset Original(Offset place) => place;

    Verdict CheckOne(Rename rename, (Offset Place, string Role, string Identity)[] expected, HashSet<string> unknown,
        HashSet<string> contracts, ILookup<string, string> diagnostics, HashSet<Offset?> broken)
    {
        if (rename.Edits.Length == 0) return new Verdict("falseSafe", "no-edits");
        var changed = (SyntaxTree[])trees.Clone();
        var project = compilation;
        Dictionary<int, Changes> maps = [];
        try
        {
            foreach (var group in rename.Edits.GroupBy(edit => edit.Start[0]))
            {
                var tree = trees[group.Key];
                var map = new Changes(tree.GetText(), group.Select(edit => (Locate(trees, edit.Start), Locate(trees, edit.End), edit)));
                maps.Add(group.Key, map);
                changed[group.Key] = tree.WithChangedText(map.Text);
                project = project.ReplaceSyntaxTree(tree, changed[group.Key]);
            }
        }
        catch (Exception error) when (error is InvalidDataException or ArgumentException or IndexOutOfRangeException)
        {
            return new Verdict("falseSafe", "invalid-edit");
        }
        Offset Inverse(Offset place) => maps.TryGetValue(place.File, out var map) ? place with { Start = map.Back(place.Start) } : place;
        var occurrences = new Dictionary<string, int>(StringComparer.Ordinal);
        var renamedWord = Identifier(rename.Next);
        Regex? renamedInMessage = renamedWord.Length == 0 ? null : new Regex(
            $@"(?<![\p{{L}}\p{{Nd}}_]){Regex.Escape(renamedWord)}(?![\p{{L}}\p{{Nd}}_])");
        // An old message or the name of an outside member can have the new name in it already, or the renamed one.
        string Before(string text) => renamedInMessage?.Replace(text, _ => rename.Name) ?? text;
        var added = Diagnostics(project).Where(diagnostic =>
        {
            var said = DiagnosticKey(diagnostic, Inverse);
            foreach (var key in new[] { said, Before(said) })
            {
                occurrences.TryGetValue(key, out var count);
                if (count >= diagnostics[key].Count()) continue;
                occurrences[key] = count + 1;
                return false;
            }
            return true;
        }).ToArray();
        // Code that did not compile before says nothing about the edit.
        if (added.Length != 0 && added.All(diagnostic => broken.Contains(PlaceOf(diagnostic, Inverse))))
            return new Verdict("unknown", "error-before-and-after");
        if (added.Length != 0)
            return new Verdict("falseSafe", "new-diagnostic", added.Take(8).Select(diagnostic => ProblemOf(diagnostic, changed)).ToArray());

        var reader = new BindingReader(project, changed, files);
        var after = reader.Read().ToArray();
        var atOldPlace = after.ToLookup(row => Inverse(row.Place));
        foreach (var (place, role, identity) in expected)
        {
            // A replacement can add a qualifier or split an inferred anonymous-object label
            // into a property plus its value. Compare the binding within that replacement, not
            // a spelling at a fixed column. The other tokens retain their exact positions.
            var matches = atOldPlace[place];
            bool IsSame(string key) => key == identity || Before(key) == identity;
            if (!matches.Any(row => SameRole(role, row.Role) && row.Symbol is not null && IsSame(Key(reader, row.Symbol, Inverse))))
                return new Verdict("falseSafe", "changed-binding", At: Position(trees, place));
        }
        var links = Contracts(reader, after, Inverse).Select(link => contracts.Contains(link) ? link : Before(link));
        if (!contracts.SetEquals(links)) return new Verdict("falseSafe", "changed-contract");
        var target = Locate(trees, rename.At);
        if (!atOldPlace[target].Any(row => row.Role == "decl" && row.Name == Identifier(rename.Next)))
            return new Verdict("unknown", "rename-target-not-confirmed");
        if (unknown.Contains(rename.Name) || unknown.Contains(Identifier(rename.Next)))
            return new Verdict("unknown", "unresolved-same-name");
        // The build itself may still have errors. Equal diagnostics and bindings in that case
        // are evidence only for the portion that was available, not for generated/package code.
        return new Verdict("equivalent");
    }

    static bool SameRole(string original, string changed) => (original == "decl") == (changed == "decl");
    static string Identifier(string name) => SyntaxFactory.ParseToken(name).ValueText;

    Offset? PlaceOf(Diagnostic diagnostic, Func<Offset, Offset> map)
    {
        var file = diagnostic.Location.SourceTree?.FilePath;
        return file is not null && files.TryGetValue(file, out var i) ? map(new Offset(i, diagnostic.Location.SourceSpan.Start)) : null;
    }

    string DiagnosticKey(Diagnostic diagnostic, Func<Offset, Offset> map)
    {
        var place = PlaceOf(diagnostic, map)?.ToString() ?? diagnostic.Location.SourceTree?.FilePath;
        return $"{diagnostic.Id}:{place}:{diagnostic.GetMessage(CultureInfo.InvariantCulture)}";
    }

    static string Key(BindingReader reader, ISymbol symbol, Func<Offset, Offset> map)
    {
        var canonical = BindingReader.Canonical(symbol);
        var places = reader.Anchors(symbol);
        if (places.Length != 0)
        {
            var kind = canonical is IMethodSymbol method ? $"{method.Kind}/{method.MethodKind}" : canonical.Kind.ToString();
            return kind + ":" + string.Join(',', places.Select(map).Distinct().OrderBy(place => place.File)
                .ThenBy(place => place.Start).Select(place => $"{place.File}/{place.Start}"));
        }
        if (canonical is IParameterSymbol p) return $"parameter:{p.Ordinal}/{Key(reader, p.ContainingSymbol, map)}";
        if (canonical is IMethodSymbol { AssociatedSymbol: { } owner } accessor)
            return $"{accessor.MethodKind}:{Key(reader, owner, map)}";
        var qualified = canonical.GetDocumentationCommentId() ?? canonical.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);
        return $"{canonical.Kind}:{canonical.ContainingAssembly?.Identity}:{qualified}";
    }

    static HashSet<string> Contracts(BindingReader reader, Binding[] rows, Func<Offset, Offset> map)
    {
        var seen = new HashSet<ISymbol>(SymbolEqualityComparer.Default);
        var links = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in rows)
        {
            if (row.Role != "decl" || row.Symbol is not INamedTypeSymbol type || !seen.Add(type)) continue;
            if (type.TypeKind is not (TypeKind.Class or TypeKind.Struct or TypeKind.Interface)) continue;
            var owner = Key(reader, type, map);
            foreach (var member in type.GetMembers())
            {
                var overridden = member switch
                {
                    IMethodSymbol method => (ISymbol?)method.OverriddenMethod,
                    IPropertySymbol property => property.OverriddenProperty,
                    IEventSymbol @event => @event.OverriddenEvent,
                    _ => null,
                };
                if (overridden is not null) links.Add($"override:{Key(reader, member, map)}:{Key(reader, overridden, map)}");
            }
            foreach (var iface in type.AllInterfaces)
            {
                foreach (var member in iface.GetMembers())
                {
                    if (member is not (IMethodSymbol or IPropertySymbol or IEventSymbol)) continue;
                    var implementation = type.FindImplementationForInterfaceMember(member);
                    if (implementation is not null)
                        links.Add($"interface:{owner}:{Key(reader, member, map)}:{Key(reader, implementation, map)}");
                }
            }
        }
        return links;
    }

    sealed class Changes
    {
        readonly (int Before, int After, int Length, int Delta)[] edits;
        internal SourceText Text { get; }

        internal Changes(SourceText text, IEnumerable<(Offset Start, Offset End, Edit Edit)> changes)
        {
            var deltas = new List<(int, int, int, int)>();
            var replacements = new List<TextChange>();
            var delta = 0;
            var previous = -1;
            foreach (var (start, end, edit) in changes.OrderBy(change => change.Start.Start))
            {
                if (start.File != end.File || start.Start < previous || end.Start <= start.Start)
                    throw new InvalidDataException("Edits must replace disjoint ranges in one file each.");
                var span = TextSpan.FromBounds(start.Start, end.Start);
                if (text.ToString(span) != edit.Before) throw new InvalidDataException("Edit text does not match.");
                previous = end.Start;
                var after = start.Start + delta;
                delta += edit.After.Length - span.Length;
                deltas.Add((start.Start, after, edit.After.Length, delta));
                replacements.Add(new TextChange(span, edit.After));
            }
            edits = [.. deltas];
            Text = text.WithChanges(replacements);
        }

        internal int Back(int pos)
        {
            var delta = 0;
            foreach (var edit in edits)
            {
                if (pos < edit.After) break;
                if (pos < edit.After + edit.Length) return edit.Before;
                delta = edit.Delta;
            }
            return pos - delta;
        }
    }
}
