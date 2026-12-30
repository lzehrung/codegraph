using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;

namespace CodegraphTruth;

sealed record Binding(Offset Place, string Name, string Role, ISymbol? Symbol, string? Reason = null)
{
    internal ISymbol[] Alternates { get; init; } = [];
    internal ISymbol[] OptionalAlternates { get; init; } = [];
}

sealed class BindingReader(CSharpCompilation compilation, SyntaxTree[] trees, Dictionary<string, int> files)
{
    readonly Dictionary<ISymbol, Offset[]> anchors = new(SymbolEqualityComparer.Default);
    readonly Dictionary<INamedTypeSymbol, bool> duplicateTypes = new(SymbolEqualityComparer.Default);
    readonly Dictionary<string, List<Offset>> namespaces = new(StringComparer.Ordinal);
    readonly Dictionary<Offset, ISymbol> namespaceDeclarations = [];
    readonly Dictionary<SyntaxTree, SemanticModel> models = [];
    internal SemanticModel Model(SyntaxTree tree)
    {
        if (!models.TryGetValue(tree, out var model)) models.Add(tree, model = compilation.GetSemanticModel(tree));
        return model;
    }

    internal static ISymbol Canonical(ISymbol symbol) => symbol switch
    {
        IMethodSymbol method => (method.ReducedFrom ?? method).OriginalDefinition,
        IFieldSymbol { ContainingType.IsTupleType: true } => symbol,
        IPropertySymbol { ContainingType.IsAnonymousType: true } => symbol,
        _ => symbol.OriginalDefinition,
    };

    internal Offset[] Anchors(ISymbol? symbol)
    {
        if (symbol is null) return [];
        if (symbol is INamespaceSymbol ns)
            return namespaces.TryGetValue(ns.ToDisplayString(), out var all) ? [.. all] : [];
        symbol = Canonical(symbol);
        // Roslyn can regard the shape of two tuples or anonymous objects as equal;
        // their member spellings can nevertheless originate at different tokens.
        var lexical = symbol is IFieldSymbol { ContainingType.IsTupleType: true } or
            IPropertySymbol { ContainingType.IsAnonymousType: true };
        Offset[]? result;
        if (!lexical && anchors.TryGetValue(symbol, out result)) return result;
        IEnumerable<Location> locations = symbol.Locations;
        if (symbol is IMethodSymbol method)
        {
            locations = WithPartial(locations, method.PartialDefinitionPart, method.PartialImplementationPart);
            if (method.IsImplicitlyDeclared && method.MethodKind == MethodKind.Constructor)
                locations = method.ContainingType.Locations;
            // `Invoke` of a delegate is written nowhere, although Roslyn points to the name of the type.
            if (method.MethodKind == MethodKind.DelegateInvoke) locations = [];
        }
        // An element of a tuple has the name that is written for it, or the last one of its value. `Item1` means that
        // element too. Without a name of its own, it is written nowhere.
        if (symbol is IFieldSymbol { ContainingType.IsTupleType: true } field)
        {
            var name = field.ContainingType.TupleElements.FirstOrDefault(element =>
                element.CorrespondingTupleField?.Name == field.CorrespondingTupleField?.Name)?.Name ?? field.Name;
            locations = locations.Where(location => location.SourceTree is not null).SelectMany(location =>
                location.SourceTree!.GetRoot().FindNode(location.SourceSpan).DescendantTokens()
                    .Where(token => token.ValueText == name).TakeLast(1).Select(token => token.GetLocation()));
        }
        if (symbol is IPropertySymbol property)
            locations = WithPartial(locations, property.PartialDefinitionPart, property.PartialImplementationPart);
        if (symbol is IEventSymbol @event)
            locations = WithPartial(locations, @event.PartialDefinitionPart, @event.PartialImplementationPart);
        result = locations.Where(location => location.SourceTree is not null && files.ContainsKey(location.SourceTree.FilePath))
            .Select(location => new Offset(files[location.SourceTree!.FilePath], location.SourceSpan.Start)).Distinct()
            .OrderBy(place => place.File).ThenBy(place => place.Start).ToArray();
        if (!lexical) anchors.Add(symbol, result);
        return result;
    }

    static IEnumerable<Location> WithPartial(IEnumerable<Location> locations, ISymbol? definition, ISymbol? implementation) =>
        locations.Concat(definition?.Locations ?? ImmutableArray<Location>.Empty)
            .Concat(implementation?.Locations ?? ImmutableArray<Location>.Empty);

    void ReadNamespaces()
    {
        for (var file = 0; file < trees.Length; file++)
        {
            var tree = trees[file];
            foreach (var decl in tree.GetRoot().DescendantNodes().OfType<BaseNamespaceDeclarationSyntax>())
            {
                var symbol = Model(tree).GetDeclaredSymbol(decl);
                foreach (var part in decl.Name.DescendantNodesAndSelf().OfType<SimpleNameSyntax>().Reverse())
                {
                    if (symbol is null || part.Identifier.IsMissing) break;
                    var key = symbol.ToDisplayString();
                    if (!namespaces.TryGetValue(key, out var places)) namespaces.Add(key, places = []);
                    var at = new Offset(file, part.SpanStart);
                    places.Add(at);
                    namespaceDeclarations.Add(at, symbol);
                    symbol = symbol.ContainingNamespace;
                }
            }
        }
    }

    internal static bool IsNameToken(SyntaxToken token) => token.IsKind(SyntaxKind.IdentifierToken) &&
        !token.IsMissing && token.Parent is not (XmlNameSyntax or XmlPrefixSyntax);

    bool DuplicateType(ISymbol? symbol)
    {
        var type = symbol as INamedTypeSymbol ?? symbol?.ContainingType;
        if (type is null || type.DeclaringSyntaxReferences.Length < 2) return false;
        if (!duplicateTypes.TryGetValue(type, out var duplicate))
        {
            duplicate = type.DeclaringSyntaxReferences.Any(reference => reference.GetSyntax() is not TypeDeclarationSyntax decl ||
                !decl.Modifiers.Any(SyntaxKind.PartialKeyword));
            duplicateTypes.Add(type, duplicate);
        }
        return duplicate;
    }

    internal IEnumerable<Binding> Read()
    {
        ReadNamespaces();
        for (var file = 0; file < trees.Length; file++)
        {
            var tree = trees[file];
            var model = Model(tree);
            foreach (var token in tree.GetRoot().DescendantTokens(descendIntoTrivia: true))
            {
                if (token.IsMissing) continue;
                var at = new Offset(file, token.SpanStart);
                if (IsNameToken(token))
                {
                    var row = ReadIdentifier(model, token, at);
                    yield return DuplicateType(row.Symbol)
                        ? new Binding(at, row.Name, row.Role, null, "duplicate-declaration")
                        : row;
                }
                else if (token.Parent is BaseObjectCreationExpressionSyntax creation && token == creation.NewKeyword)
                    yield return FromSymbol(at, token, "implicit", model.GetSymbolInfo(creation));
                else if (token.Parent is ConstructorInitializerSyntax initializer && token == initializer.ThisOrBaseKeyword)
                    yield return FromSymbol(at, token, "implicit", model.GetSymbolInfo(initializer));
                else if (token.Parent is IndexerDeclarationSyntax indexer && token == indexer.ThisKeyword)
                    yield return new Binding(at, "this", "decl", model.GetDeclaredSymbol(indexer));
                else if (token.Parent is BracketedArgumentListSyntax args && token == args.OpenBracketToken &&
                    args.Parent is ExpressionSyntax access && model.GetSymbolInfo(access).Symbol is IPropertySymbol property)
                    yield return new Binding(at, "[", "implicit", property);
            }
        }
    }

    Binding ReadIdentifier(SemanticModel model, SyntaxToken token, Offset at)
    {
        if (namespaceDeclarations.TryGetValue(at, out var ns)) return new Binding(at, token.ValueText, "decl", ns);
        var node = token.Parent!;
        if (node is NameEqualsSyntax aliasName && aliasName.Parent is UsingDirectiveSyntax directive)
            return AliasBinding(at, token, "decl", model.GetDeclaredSymbol(directive));
        if (node is SimpleNameSyntax name && token == name.Identifier)
        {
            if (name.Parent is NameEqualsSyntax equals && equals.Parent is UsingDirectiveSyntax usingDirective)
                return AliasBinding(at, token, "decl", model.GetDeclaredSymbol(usingDirective));
            if (name.Parent is DirectiveTriviaSyntax || name.Ancestors().Any(parent => parent is DirectiveTriviaSyntax))
                return new Binding(at, token.ValueText, "directive", null, "preprocessor");
            if (name.Parent is AliasQualifiedNameSyntax qualified && qualified.Alias == name && token.Text == "global")
                return new Binding(at, token.ValueText, "qualifier", null, "language");
            if (model.GetAliasInfo(name) is { } alias)
            {
                // `new Alias()` also runs a constructor of the type.
                var made = name.Parent is BaseObjectCreationExpressionSyntax or AttributeSyntax ? name.Parent : null;
                var constructor = made is null ? null : model.GetSymbolInfo(made).Symbol;
                var used = AliasBinding(at, token, "alias", alias);
                return constructor is null ? used : used with { OptionalAlternates = [.. used.OptionalAlternates, constructor] };
            }
            var info = model.GetSymbolInfo(name);
            if (name.Parent is XmlNameAttributeSyntax xmlName)
                return FromSymbol(at, token, "doc-name", model.GetSymbolInfo(xmlName.Identifier));
            if (name.Parent is NameMemberCrefSyntax member && info.Symbol is null)
                info = model.GetSymbolInfo(member);
            var role = Role(name, info.Symbol);
            var outer = RightmostChain(name);
            if (outer.Parent is ObjectCreationExpressionSyntax creation && creation.Type == outer)
            {
                var constructed = model.GetSymbolInfo(creation);
                if (constructed.Symbol is IMethodSymbol { IsImplicitlyDeclared: false } ctor && Anchors(ctor).Length != 0)
                    return new Binding(at, token.ValueText, "constructor", ctor) { Alternates = [ctor.ContainingType] };
                if (constructed.Symbol is null && constructed.CandidateReason != CandidateReason.None)
                    return FromSymbol(at, token, "constructor", constructed);
                return FromSymbol(at, token, "constructor", info);
            }
            if (outer.Parent is AttributeSyntax attribute && attribute.Name == outer)
            {
                var found = model.GetSymbolInfo(attribute);
                if (found.Symbol is IMethodSymbol ctor)
                    return new Binding(at, token.ValueText, "attribute", ctor.ContainingType)
                    { Alternates = ctor.IsImplicitlyDeclared ? [] : [ctor] };
                return FromSymbol(at, token, "attribute", found);
            }
            if (name.Parent is InvocationExpressionSyntax call && call.Expression == name &&
                token.ValueText == "nameof" && model.GetOperation(call) is INameOfOperation)
                return new Binding(at, token.ValueText, "operator", null, "language");
            if (name is IdentifierNameSyntax id && id.IsVar && info.Symbol is null && model.GetTypeInfo(id).Type is { } type)
                return type.TypeKind == TypeKind.Error
                    ? new Binding(at, token.ValueText, "inferred-type", null, "error-type")
                    : new Binding(at, token.ValueText, "inferred-type", type);
            if (name.Parent is NameColonSyntax label && label.Parent is ArgumentSyntax argument &&
                argument.Parent is TupleExpressionSyntax tuple && model.GetTypeInfo(tuple).Type is INamedTypeSymbol tupleType && tupleType.IsTupleType)
                return new Binding(at, token.ValueText, "decl", tupleType.TupleElements[tuple.Arguments.IndexOf(argument)]);
            if (name.Parent is NameEqualsSyntax initializer && initializer.Parent is AnonymousObjectMemberDeclaratorSyntax memberDecl &&
                model.GetDeclaredSymbol(memberDecl) is { } projection)
                return new Binding(at, token.ValueText, "decl", projection);
            if (info.Symbol is null && name.Parent is MemberAccessExpressionSyntax access && access.Name == name &&
                model.GetTypeInfo(access.Expression).Type?.TypeKind == TypeKind.Dynamic)
                return new Binding(at, token.ValueText, role, null, "dynamic");
            if (info.Symbol is null && name.Parent is MemberBindingExpressionSyntax binding &&
                binding.Ancestors().OfType<ConditionalAccessExpressionSyntax>().FirstOrDefault() is { } conditional &&
                model.GetTypeInfo(conditional.Expression).Type?.TypeKind == TypeKind.Dynamic)
                return new Binding(at, token.ValueText, role, null, "dynamic");
            if (info.Symbol is IMethodSymbol method && ErrorSignature(method, model.GetTypeInfo(name).ConvertedType))
                return new Binding(at, token.ValueText, role, null, "error-signature");
            return FromSymbol(at, token, role, info);
        }
        if (node is TupleElementSyntax element && element.Identifier == token &&
            element.Parent is TupleTypeSyntax tupleSyntax && model.GetTypeInfo(tupleSyntax).Type is INamedTypeSymbol tupleSymbol && tupleSymbol.IsTupleType)
            return new Binding(at, token.ValueText, "decl", tupleSymbol.TupleElements[tupleSyntax.Elements.IndexOf(element)]);
        if (node is DefineDirectiveTriviaSyntax or UndefDirectiveTriviaSyntax)
            return new Binding(at, token.ValueText, "directive", null, "preprocessor");
        if (model.GetDeclaredSymbol(node) is { } declared)
            return new Binding(at, token.ValueText, "decl", declared);
        return new Binding(at, token.ValueText, "unclassified", null, "no-declared-symbol");
    }

    static bool ErrorSignature(IMethodSymbol method, ITypeSymbol? converted) =>
        ErrorType(converted) || ErrorType(method.ContainingType) ||
        method.TypeArguments.Any(ErrorType) || method.Parameters.Any(parameter => ErrorType(parameter.Type));

    static bool ErrorType(ITypeSymbol? type) => type switch
    {
        IErrorTypeSymbol => true,
        IArrayTypeSymbol array => ErrorType(array.ElementType),
        IPointerTypeSymbol pointer => ErrorType(pointer.PointedAtType),
        INamedTypeSymbol named => named.TypeArguments.Any(ErrorType),
        _ => false,
    };

    static Binding AliasBinding(Offset at, SyntaxToken token, string role, IAliasSymbol? alias)
    {
        if (alias is null || alias.Target is ITypeSymbol { TypeKind: TypeKind.Error })
            return new Binding(at, token.ValueText, role, null, "absent-alias-target");
        return new Binding(at, token.ValueText, role, alias) { OptionalAlternates = [alias.Target] };
    }

    static Binding FromSymbol(Offset at, SyntaxToken token, string role, SymbolInfo info)
    {
        if (info.Symbol is ITypeSymbol { TypeKind: TypeKind.Error })
            return new Binding(at, token.ValueText, role, null, "error-type");
        if (info.Symbol is not null) return new Binding(at, token.ValueText, role, info.Symbol);
        var reason = info.CandidateReason == CandidateReason.None ? "unresolved" : $"candidate:{info.CandidateReason}";
        return new Binding(at, token.ValueText, role, null, reason);
    }

    static SyntaxNode RightmostChain(SimpleNameSyntax name)
    {
        SyntaxNode node = name;
        while (true)
        {
            if (node.Parent is QualifiedNameSyntax q && q.Right == node) node = q;
            else if (node.Parent is AliasQualifiedNameSyntax a && a.Name == node) node = a;
            else return node;
        }
    }

    static string Role(SimpleNameSyntax name, ISymbol? symbol)
    {
        if (name.Ancestors().Any(parent => parent is CrefSyntax)) return "cref";
        if (name.Ancestors().Any(parent => parent is UsingDirectiveSyntax)) return "using";
        if (name.Parent is NameColonSyntax label && label.Parent is ArgumentSyntax) return "named-argument";
        if (name.Parent is NameEqualsSyntax equals && equals.Parent is AttributeArgumentSyntax) return "named-attribute";
        if (name is IdentifierNameSyntax { IsVar: true } && symbol is not INamedTypeSymbol { Name: "var" }) return "inferred-type";
        if (name.Parent is InvocationExpressionSyntax call && call.Expression == name) return "bare-call";
        if ((name.Parent is MemberAccessExpressionSyntax access && access.Name == name) || name.Parent is MemberBindingExpressionSyntax)
        {
            if (name.Parent.Parent is InvocationExpressionSyntax) return "member-call";
            return "member";
        }
        if (name.Parent is QualifiedNameSyntax or AliasQualifiedNameSyntax) return "qualified-name";
        return symbol is ITypeSymbol ? "type" : "name";
    }
}
