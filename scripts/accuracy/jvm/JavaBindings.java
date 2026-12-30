import com.sun.source.doctree.ParamTree;
import com.sun.source.doctree.ReferenceTree;
import com.sun.source.tree.*;
import com.sun.source.util.*;
import com.sun.tools.javac.api.BasicJavacTask;
import com.sun.tools.javac.code.Symbol.PackageSymbol;
import com.sun.tools.javac.parser.ScannerFactory;
import com.sun.tools.javac.parser.Tokens.Token;
import com.sun.tools.javac.parser.Tokens.TokenKind;
import com.sun.tools.javac.tree.JCTree;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import javax.lang.model.element.*;
import javax.lang.model.util.ElementFilter;
import javax.lang.model.util.Elements;
import javax.lang.model.type.TypeKind;
import javax.lang.model.util.Types;
import javax.tools.*;

/** Source locations come from javac's parser, lexer and attributed symbols. */
public final class JavaBindings {
    private record Place(String file, int offset) {}
    private record Site(Place at, String spelling, String role, List<Place> targets, String status, String identity) {}
    private record Source(String file, List<Token> tokens) {
        Token name(int start, int end, String name, boolean last) {
            if (start < 0 || end < start) return null;
            int low = 0, high = tokens.size();
            while (low < high) {
                int mid = (low + high) >>> 1;
                if (tokens.get(mid).pos < start) low = mid + 1;
                else high = mid;
            }
            Token found = null;
            for (int i = low; i < tokens.size(); i++) {
                Token token = tokens.get(i);
                if (token.endPos > end) break;
                if (token.name().contentEquals(name)) {
                    found = token;
                    if (!last) break;
                }
            }
            return found;
        }
    }

    private final Map<String, Source> sources = new HashMap<>();
    private final Map<String, Place> kotlin = new HashMap<>();
    private final Map<Place, Site> sites = new LinkedHashMap<>();
    private final Set<String> knownPackages = new HashSet<>();
    private final DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
    private final Map<JavaFileObject, Set<Integer>> failures = new HashMap<>();
    private final Path root;
    private Trees trees;
    private DocTrees docs;
    private Types types;
    private ScannerFactory lexer;
    private Elements elements;

    JavaBindings(Path root) { this.root = root.toAbsolutePath().normalize(); }

    private String file(JavaFileObject object) {
        return root.relativize(Path.of(object.toUri()).normalize()).toString();
    }

    private List<Token> tokens(String text) {
        var scanner = lexer.newScanner(text, false);
        var tokens = new ArrayList<Token>();
        for (scanner.nextToken(); scanner.token().kind != TokenKind.EOF; scanner.nextToken()) {
            var token = scanner.token();
            if (token.kind == TokenKind.IDENTIFIER) tokens.add(token);
        }
        return tokens;
    }

    private int start(CompilationUnitTree unit, Tree node) {
        return (int) trees.getSourcePositions().getStartPosition(unit, node);
    }

    private int end(CompilationUnitTree unit, Tree node) {
        return (int) trees.getSourcePositions().getEndPosition(unit, node);
    }

    private Place definition(TreePath path) {
        var node = path.getLeaf();
        var unit = path.getCompilationUnit();
        var source = sources.get(file(unit.getSourceFile()));
        var element = trees.getElement(path);
        if (source == null || element == null) return null;
        String name = element.getSimpleName().toString();
        if (element.getKind() == ElementKind.CONSTRUCTOR) name = element.getEnclosingElement().getSimpleName().toString();
        int first = start(unit, node), limit = end(unit, node);
        if (first < 0 || limit < first) return null;
        int preferred = ((JCTree) node).pos;
        Token token = source.name(preferred, limit, name, false);
        // Enum constants have a synthetic type and initializer whose positions
        // can equal the name's position, even without a written argument list.
        if (node instanceof VariableTree variable && element.getKind() != ElementKind.ENUM_CONSTANT) {
            int typeEnd = variable.getType() == null ? -1 : end(unit, variable.getType());
            int initializer = variable.getInitializer() == null ? -1 : start(unit, variable.getInitializer());
            if (typeEnd >= first) first = typeEnd;
            if (initializer >= first) limit = initializer;
            token = source.name(first, limit, name, true);
        } else if (node instanceof MethodTree method) {
            if (method.getBody() != null) limit = start(unit, method.getBody());
            if (method.getReturnType() != null) first = end(unit, method.getReturnType());
            token = source.name(Math.max(first, preferred), limit, name, false);
        }
        return token == null ? null : new Place(source.file, token.pos);
    }

    private String identity(Element element) {
        if (element instanceof PackageElement pkg) return "package:" + pkg.getQualifiedName();
        if (element instanceof TypeElement type) return type.getQualifiedName().toString();
        if (!(element.getEnclosingElement() instanceof TypeElement owner)) return element.toString();
        String key = owner.getQualifiedName() + "#" + element.getSimpleName();
        if (element instanceof ExecutableElement executable) {
            var signature = new StringJoiner(",", key + "(", ")");
            for (var param : executable.getParameters()) signature.add(types.erasure(param.asType()).toString());
            return signature.toString();
        }
        return key;
    }

    private Place target(Element element) {
        // A package can have a package-info.java, but its name is a namespace,
        // not an identifier declaration associated with that particular file.
        if (element == null || element instanceof PackageElement || element instanceof ModuleElement) return null;
        // A compact constructor has no parameter tokens. Its implicit parameters
        // take their names from the header, unlike a written canonical constructor.
        if (element.getKind() == ElementKind.PARAMETER
                && element.getEnclosingElement() instanceof com.sun.tools.javac.code.Symbol.MethodSymbol ctor
                && (ctor.flags() & com.sun.tools.javac.code.Flags.COMPACT_RECORD_CONSTRUCTOR) != 0
                && ctor.getEnclosingElement() instanceof TypeElement record) {
            for (var component : record.getRecordComponents()) {
                if (component.getSimpleName().equals(element.getSimpleName())) return target(component);
            }
        }
        var tree = trees.getPath(element);
        if (tree != null && !(tree.getLeaf() instanceof CompilationUnitTree)) {
            var place = definition(tree);
            if (place != null) return place;
        }
        if (element.getKind() == ElementKind.CONSTRUCTOR) {
            var owner = trees.getPath(element.getEnclosingElement());
            if (owner != null) return definition(owner);
        }
        if (element.getEnclosingElement() instanceof TypeElement type && type.getKind() == ElementKind.RECORD) {
            for (var component : type.getRecordComponents()) {
                if (element != component && element != component.getAccessor()) continue;
                for (var field : ElementFilter.fieldsIn(type.getEnclosedElements())) {
                    if (!field.getSimpleName().equals(component.getSimpleName())) continue;
                    var fieldTree = trees.getPath(field);
                    if (fieldTree != null) return definition(fieldTree);
                }
            }
        }
        return kotlin.isEmpty() ? null : kotlin.get(identity(element));
    }

    private void recordPackage(Element element) {
        PackageElement pkg = null;
        if (element instanceof PackageSymbol pack && pack.exists()) pkg = pack;
        else if (element instanceof TypeElement type && type.asType().getKind() != TypeKind.ERROR) {
            pkg = elements.getPackageOf(type);
        }
        if (pkg == null) return;
        String name = pkg.getQualifiedName().toString();
        // javac can place a prefix such as java in the unnamed module while its
        // attributed child (java.util.List) belongs to a named platform module.
        while (!name.isEmpty() && knownPackages.add(name)) {
            int dot = name.lastIndexOf('.');
            if (dot < 0) break;
            name = name.substring(0, dot);
        }
    }

    private void put(Place at, String name, String role, Element element) {
        recordPackage(element);
        Place binding = role.equals("decl") ? at : target(element);
        boolean unresolved = binding == null && (element == null || element.asType().getKind() == TypeKind.ERROR
                || element.getSimpleName().contentEquals("<any>")
                || (element instanceof PackageSymbol pkg && !pkg.exists()));
        String status = binding != null ? "project" : unresolved ? "unresolved" : "outside";
        String identity = (status.equals("outside") || element instanceof PackageElement) ? identity(element) : "";
        sites.put(at, new Site(at, name, role, binding == null ? List.of() : List.of(binding), status, identity));
    }

    private final class Names extends TreePathScanner<Void, Void> {
        final CompilationUnitTree unit;
        final Source source;
        final String text;
        final Set<Integer> errors;

        Names(CompilationUnitTree unit) throws IOException {
            this.unit = unit;
            source = sources.get(file(unit.getSourceFile()));
            text = unit.getSourceFile().getCharContent(false).toString();
            errors = failures.getOrDefault(unit.getSourceFile(), Set.of());
        }

        private void declaration() {
            Element symbol = trees.getElement(getCurrentPath());
            if (symbol == null) return;
            Place place = definition(getCurrentPath());
            if (place != null) {
                String name = symbol.getSimpleName().toString();
                if (symbol.getKind() == ElementKind.CONSTRUCTOR) name = symbol.getEnclosingElement().getSimpleName().toString();
                put(place, name, "decl", symbol);
            }
            document();
        }

        void document() {
            var comment = docs.getDocCommentTree(getCurrentPath());
            if (comment == null) return;
            new DocTreePathScanner<Void, Void>() {
                void bound(DocTreePath path, String name, String role, long first, long limit) {
                    if (first < 0 || limit < first) return;
                    var local = new Source(source.file, tokens(text.substring((int) first, (int) limit)));
                    Token token = local.name(0, (int) (limit - first), name, true);
                    if (token != null) put(new Place(source.file, (int) first + token.pos), name, role, docs.getElement(path));
                }

                @Override public Void visitParam(ParamTree node, Void unused) {
                    var positions = docs.getSourcePositions();
                    bound(new DocTreePath(getCurrentPath(), node.getName()), node.getName().getName().toString(), "javadoc-param",
                            positions.getStartPosition(unit, comment, node.getName()),
                            positions.getEndPosition(unit, comment, node.getName()));
                    return super.visitParam(node, unused);
                }

                @Override public Void visitReference(ReferenceTree node, Void unused) {
                    var positions = docs.getSourcePositions();
                    long first = positions.getStartPosition(unit, comment, node);
                    long last = positions.getEndPosition(unit, comment, node);
                    String signature = node.getSignature();
                    int args = signature.indexOf('(');
                    String head = args < 0 ? signature : signature.substring(0, args);
                    int separator = Math.max(head.lastIndexOf('.'), head.lastIndexOf('#'));
                    String name = head.substring(separator + 1).trim();
                    if (head.contains("#") && first >= 0) {
                        int hash = text.indexOf('#', (int) first);
                        if (hash >= first && hash < last) {
                            if (hash > first && docs.getType(getCurrentPath()) instanceof javax.lang.model.type.DeclaredType type) {
                                var qualifier = type.asElement();
                                var qualifierName = qualifier.getSimpleName().toString();
                                var local = new Source(source.file, tokens(text.substring((int) first, hash)));
                                var token = local.name(0, hash - (int) first, qualifierName, true);
                                if (token != null) put(new Place(source.file, (int) first + token.pos), qualifierName, "javadoc-type", qualifier);
                            }
                            first = hash + 1L;
                        }
                    }
                    if (args >= 0 && first >= 0) {
                        int physical = text.indexOf('(', (int) first);
                        if (physical >= first && physical < last) last = physical;
                    }
                    bound(getCurrentPath(), name, "javadoc-link", first, last);
                    return null;
                }
            }.scan(new DocTreePath(getCurrentPath(), comment), null);
        }

        // javac can report a real overload after recovery treated a missing
        // parameter or argument type as compatible with every other type.
        private boolean inDoubt(Tree call, List<? extends ExpressionTree> arguments, Element symbol) {
            if (errors.contains(((JCTree) call).pos)) return true;
            if (symbol instanceof ExecutableElement method && method.getParameters().stream()
                    .anyMatch(parameter -> parameter.asType().getKind() == TypeKind.ERROR)) return true;
            for (var argument : arguments) {
                var type = ((JCTree) argument).type;
                if (type != null && type.getKind() == TypeKind.ERROR) return true;
            }
            return false;
        }

        private void use(Tree node, String name, int first, String role, Element symbol) {
            Token token = source.name(first, end(unit, node), name, true);
            if (token == null) return;
            var parent = getCurrentPath().getParentPath().getLeaf();
            if (parent instanceof MethodInvocationTree call && call.getMethodSelect() == node
                    && (errors.contains(token.pos) || inDoubt(call, call.getArguments(), symbol))) symbol = null;
            put(new Place(source.file, token.pos), name, role, symbol);
        }

        @Override public Void visitClass(ClassTree node, Void unused) { declaration(); return super.visitClass(node, unused); }
        @Override public Void visitMethod(MethodTree node, Void unused) { declaration(); return super.visitMethod(node, unused); }
        @Override public Void visitVariable(VariableTree node, Void unused) { declaration(); return super.visitVariable(node, unused); }
        @Override public Void visitTypeParameter(TypeParameterTree node, Void unused) { declaration(); return super.visitTypeParameter(node, unused); }

        @Override public Void visitIdentifier(IdentifierTree node, Void unused) {
            use(node, node.getName().toString(), start(unit, node), "name", trees.getElement(getCurrentPath()));
            return null;
        }

        @Override public Void visitMemberSelect(MemberSelectTree node, Void unused) {
            use(node, node.getIdentifier().toString(), end(unit, node.getExpression()), "member", trees.getElement(getCurrentPath()));
            return super.visitMemberSelect(node, unused);
        }

        @Override public Void visitImport(ImportTree node, Void unused) {
            var declaration = (JCTree.JCImport) node;
            if (!node.isStatic() || !(node.getQualifiedIdentifier() instanceof JCTree.JCFieldAccess selected)
                    || selected.name.contentEquals("*")) return super.visitImport(node, unused);

            // Use the compiler's per-import scope when available. Some JDK 21
            // builds retain only the unit scope, which also has unrelated imports.
            var scope = declaration.importScope;
            Set<? extends Element> ownerMembers = null;
            if (scope == null) {
                var selectedPath = new TreePath(getCurrentPath(), selected);
                var owner = trees.getElement(new TreePath(selectedPath, selected.getExpression()));
                if (!(owner instanceof TypeElement type)) return super.visitImport(node, unused);
                ownerMembers = new HashSet<>(elements.getAllMembers(type));
                scope = ((JCTree.JCCompilationUnit) unit).namedImportScope;
            }
            scan(selected.getExpression(), unused);
            String name = selected.name.toString();
            var token = source.name(end(unit, selected.getExpression()), end(unit, selected), name, true);
            if (token == null) return null;
            var bindings = new LinkedHashSet<Place>();
            var outside = new TreeSet<String>();
            for (var symbol : scope.getSymbolsByName(selected.name)) {
                if (!symbol.getModifiers().contains(Modifier.STATIC)
                        || (ownerMembers != null && !ownerMembers.contains(symbol))) continue;
                var place = target(symbol);
                if (place == null) outside.add(identity(symbol));
                else bindings.add(place);
            }
            var targets = bindings.stream().sorted(Comparator.comparing(Place::file).thenComparingInt(Place::offset)).toList();
            var at = new Place(source.file, token.pos);
            String status = !targets.isEmpty() ? "project" : outside.isEmpty() ? "unresolved" : "outside";
            sites.put(at, new Site(at, name, "static-import", targets, status, String.join(";", outside)));
            return null;
        }

        @Override public Void visitNewClass(NewClassTree node, Void unused) {
            super.visitNewClass(node, unused);
            Element symbol = trees.getElement(getCurrentPath());
            if (symbol == null || symbol.getKind() != ElementKind.CONSTRUCTOR) return null;
            var binding = target(symbol);
            if (binding == null) return null;
            Tree identifier = node.getIdentifier();
            if (identifier instanceof ParameterizedTypeTree generic) identifier = generic.getType();
            String name = symbol.getEnclosingElement().getSimpleName().toString();
            var token = source.name(start(unit, identifier), end(unit, identifier), name, true);
            if (token == null) return null;
            var at = new Place(source.file, token.pos);
            var type = sites.get(at);
            if (errors.contains(token.pos) || inDoubt(node, node.getArguments(), symbol)) return null;
            if (type == null || type.targets.contains(binding)) return null;
            var targets = new ArrayList<>(type.targets);
            targets.add(binding);
            sites.put(at, new Site(at, name, "constructor-call", targets, "project", ""));
            return null;
        }

        @Override public Void visitMemberReference(MemberReferenceTree node, Void unused) {
            use(node, node.getName().toString(), end(unit, node.getQualifierExpression()), "method-reference", trees.getElement(getCurrentPath()));
            return super.visitMemberReference(node, unused);
        }
    }

    private static String b64(String text) {
        return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    boolean analyze(List<String> files, String classpath, Path classes, PrintWriter out, boolean generate) throws IOException {
        if (files.isEmpty()) return true;
        var compiler = ToolProvider.getSystemJavaCompiler();
        try (var manager = compiler.getStandardFileManager(diagnostics, Locale.ROOT, StandardCharsets.UTF_8)) {
            var options = List.of("--release", "21", "-proc:none", "-encoding", "UTF-8", "-Xmaxerrs", "20000",
                    "-classpath", classpath, "-d", classes.toString());
            var inputs = files.stream().map(root::resolve).toList();
            var task = (JavacTask) compiler.getTask(null, manager, diagnostics, options, null, manager.getJavaFileObjectsFromPaths(inputs));
            if (generate) return task.call();
            trees = Trees.instance(task);
            docs = DocTrees.instance(task);
            types = task.getTypes();
            elements = task.getElements();
            lexer = ScannerFactory.instance(((BasicJavacTask) task).getContext());
            var units = task.parse();
            for (var unit : units) {
                var source = unit.getSourceFile();
                String file = file(source);
                sources.put(file, new Source(file, tokens(source.getCharContent(false).toString())));
            }
            task.analyze();
            for (var error : diagnostics.getDiagnostics()) {
                if (error.getKind() == Diagnostic.Kind.ERROR) {
                    failures.computeIfAbsent(error.getSource(), ignored -> new HashSet<>()).add((int) error.getPosition());
                }
            }
            for (var unit : units) new Names(unit).scan(unit, null);
            for (var site : sites.values()) {
                var target = site.targets.isEmpty() ? null : site.targets.getFirst();
                var extra = new StringJoiner(";");
                for (int i = 1; i < site.targets.size(); i++) {
                    var place = site.targets.get(i);
                    extra.add(b64(place.file) + ":" + place.offset);
                }
                String status = site.status;
                if (status.equals("unresolved") && site.identity.startsWith("package:")
                        && knownPackages.contains(site.identity.substring("package:".length()))) status = "outside";
                out.printf("S\t%s\t%d\t%s\t%s\t%s\t%s\t%d\t%s\t%s%n", b64(site.at.file), site.at.offset,
                        b64(site.spelling), site.role, status, target == null ? "" : b64(target.file),
                        target == null ? -1 : target.offset, b64(site.identity), extra);
            }
            boolean success = true;
            for (var diag : diagnostics.getDiagnostics()) {
                if (diag.getKind() != Diagnostic.Kind.ERROR) continue;
                success = false;
                out.printf("E\t%s\t%d\t%s\t%s%n", diag.getSource() == null ? "" : b64(file(diag.getSource())),
                        diag.getPosition(), diag.getCode(), b64(diag.getMessage(Locale.ROOT)));
            }
            return success;
        }
    }

    public static void main(String[] args) throws IOException {
        Path root = Path.of(args[0]);
        Path classes = Path.of(args[1]);
        String cp = args[2].isEmpty() ? classes.toString() : classes + ":" + args[2];
        var judge = new JavaBindings(root);
        Path bridge = Path.of(args[3]);
        if (Files.exists(bridge)) {
            for (String line : Files.readAllLines(bridge)) {
                var parts = line.split("\t", -1);
                judge.kotlin.put(parts[0], new Place(parts[1], Integer.parseInt(parts[2])));
            }
        }
        var files = Files.readAllLines(Path.of(args[4])).stream().filter(x -> x.endsWith(".java")).toList();
        var writer = new PrintWriter(System.out, true, StandardCharsets.UTF_8);
        boolean generate = args[5].equals("run");
        boolean success = judge.analyze(files, cp, classes, writer, generate);
        if (!success && generate) System.exit(1);
    }
}
