@file:OptIn(
    org.jetbrains.kotlin.analysis.api.KaExperimentalApi::class,
    org.jetbrains.kotlin.analysis.api.KaContextParameterApi::class,
)

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.util.Disposer
import com.intellij.psi.*
import com.intellij.psi.util.PsiTreeUtil
import com.intellij.psi.util.TypeConversionUtil
import org.jetbrains.kotlin.analysis.api.KaSession
import org.jetbrains.kotlin.analysis.api.analyze
import org.jetbrains.kotlin.analysis.api.components.*
import org.jetbrains.kotlin.analysis.api.diagnostics.KaSeverity
import org.jetbrains.kotlin.analysis.api.resolution.resolveSuccessfulSymbols
import org.jetbrains.kotlin.analysis.api.standalone.buildStandaloneAnalysisAPISession
import org.jetbrains.kotlin.analysis.api.symbols.*
import org.jetbrains.kotlin.analysis.api.types.KaErrorType
import org.jetbrains.kotlin.analysis.project.structure.builder.*
import org.jetbrains.kotlin.asJava.elements.KtLightElement
import org.jetbrains.kotlin.asJava.findFacadeClass
import org.jetbrains.kotlin.asJava.toLightClass
import org.jetbrains.kotlin.config.AnalysisFlags
import org.jetbrains.kotlin.config.ApiVersion
import org.jetbrains.kotlin.config.LanguageFeature
import org.jetbrains.kotlin.config.LanguageVersion
import org.jetbrains.kotlin.config.LanguageVersionSettingsImpl
import org.jetbrains.kotlin.idea.references.KtReference
import org.jetbrains.kotlin.kdoc.psi.impl.KDocName
import org.jetbrains.kotlin.platform.CommonPlatforms
import org.jetbrains.kotlin.platform.jvm.JvmPlatforms
import org.jetbrains.kotlin.psi.*
import java.nio.file.Files
import java.nio.file.Path
import java.util.Base64

private fun b64(value: String) = Base64.getEncoder().encodeToString(value.toByteArray(Charsets.UTF_8))
private data class Anchor(val file: String, val offset: Int)

private class Collector(private val root: Path) {
    private val bridge = sortedMapOf<String, Anchor>()
    private val ambiguous = mutableSetOf<String>()

    private fun anchor(element: PsiElement?): Anchor? {
        val psi = when (element) {
            is KtConstructor<*> -> element.getContainingClassOrObject().nameIdentifier
            is KtPropertyAccessor -> element.property.nameIdentifier
            is KtObjectDeclaration -> element.nameIdentifier
                ?: if (element.isCompanion()) PsiTreeUtil.getParentOfType(element, KtClassOrObject::class.java)?.nameIdentifier else null
            is KtNamedDeclaration -> element.nameIdentifier
            is PsiNameIdentifierOwner -> element.nameIdentifier
            else -> null
        } ?: return null
        val source = psi.containingFile.virtualFile ?: return null
        val path = Path.of(source.path).normalize()
        if (!path.startsWith(root)) return null
        return Anchor(root.relativize(path).toString(), psi.textOffset)
    }

    private fun identity(symbol: KaSymbol): String = when (symbol) {
        is KaCallableSymbol -> symbol.callableId?.toString().orEmpty() + ":" +
            (symbol as? KaFunctionSymbol)?.valueParameters.orEmpty().joinToString(",") { it.returnType.toString() }
        is KaClassLikeSymbol -> symbol.classId?.toString().orEmpty()
        is KaPackageSymbol -> "package:${symbol.fqName}"
        else -> symbol.origin.name
    }

    private fun site(at: Anchor, spelling: String, role: String, targets: List<Anchor>, status: String, id: String = "") {
        val first = targets.firstOrNull()
        println(listOf("S", b64(at.file), at.offset, b64(spelling), role, status,
            first?.let { b64(it.file) }.orEmpty(), first?.offset ?: -1, b64(id),
            targets.drop(1).joinToString(";") { "${b64(it.file)}:${it.offset}" }).joinToString("\t"))
    }

    context(session: KaSession)
    private fun reference(at: Anchor, spelling: String, role: String, symbols: Collection<KaSymbol>) {
        val effective = symbols.map { if (it is KaSyntheticJavaPropertySymbol) it.javaGetterSymbol else it }
        val targets = effective.mapNotNull { anchor(it.psi) }.distinct().sortedWith(compareBy({ it.file }, { it.offset }))
        val ids = effective.filter { anchor(it.psi) == null }.map(::identity).sorted()
        val status = when {
            targets.isNotEmpty() -> "project"
            effective.isEmpty() -> "unresolved"
            else -> "outside"
        }
        site(at, spelling, role, targets, status, ids.joinToString(";"))
    }

    // K2 resolves an implicit label to an unnamed lambda, not to the name
    // that a caller must edit. Follow that exact lambda to its argument and
    // ask K2 which declaration the call names. A labeled expression between
    // the two means the source declares a separate label instead.
    context(session: KaSession)
    private fun bindings(name: KtSimpleNameExpression): Collection<KaSymbol> {
        val symbols = name.resolveSuccessfulSymbols()
        if (name !is KtLabelReferenceExpression) return symbols
        val lambda = when (val psi = symbols.singleOrNull()?.psi) {
            is KtFunctionLiteral -> psi.parent
            is KtLambdaExpression -> psi
            else -> return symbols
        }
        val argument = lambda.parent as? KtValueArgument ?: return symbols
        val call = PsiTreeUtil.getParentOfType(argument, KtCallExpression::class.java) ?: return symbols
        val callee = call.calleeExpression as? KtSimpleNameExpression ?: return symbols
        return callee.resolveSuccessfulSymbols()
    }

    private fun bridge(key: String, target: Anchor?) {
        if (target == null) return
        val previous = bridge.putIfAbsent(key, target)
        if (previous != null && previous != target) ambiguous.add(key)
    }

    private fun bridge(type: PsiClass) {
        val owner = type.qualifiedName ?: return
        val origin = (type as? KtLightElement<*, *>)?.kotlinOrigin
        bridge(owner, anchor(origin))
        for (method in type.methods) {
            val name = if (method.isConstructor) "<init>" else method.name
            // javac identifies a vararg parameter by its erased array type, not by the ellipsis.
            val params = method.parameterList.parameters.joinToString(",") {
                val type = it.type
                TypeConversionUtil.erasure(if (type is PsiEllipsisType) type.toArrayType() else type).canonicalText
            }
            val declaration = (method as? KtLightElement<*, *>)?.kotlinOrigin ?: if (method.isConstructor) origin else null
            bridge("$owner#$name($params)", anchor(declaration))
        }
        for (field in type.fields) {
            val declaration = (field as? KtLightElement<*, *>)?.kotlinOrigin
            bridge("$owner#${field.name}", anchor(declaration))
        }
        type.innerClasses.forEach { bridge(it) }
    }

    fun collect(file: KtFile, mixed: Boolean, multiplatform: Boolean) {
        val fileName = root.relativize(Path.of(file.virtualFile.path)).toString()
        analyze(file) {
            val errors = file.collectDiagnostics(KaDiagnosticCheckerFilter.ONLY_COMMON_CHECKERS)
                .filter { it.severity == KaSeverity.ERROR }
            for (error in errors) {
                println(listOf("E", b64(fileName), error.psi.textOffset, error.factoryName, b64(error.defaultMessage)).joinToString("\t"))
            }
            val failed = errors.mapTo(mutableSetOf()) { it.psi.textOffset }
            // Package declarations introduce namespaces, not identifier queries.
            for (element in PsiTreeUtil.collectElements(file) {
                it is KtNamedDeclaration || it is KtSimpleNameExpression || it is KDocName || it is PsiErrorElement
            }) {
                when (element) {
                    is KtNamedDeclaration -> {
                        val name = element.nameIdentifier ?: continue
                        val at = Anchor(fileName, name.textOffset)
                        site(at, name.text, "decl", listOf(at), "project")
                        if (multiplatform && (element is KtClassOrObject || element is KtNamedFunction ||
                                element is KtProperty || element is KtTypeAlias ||
                                element is KtParameter && element.hasValOrVar())) {
                            // `actual class A(actual val x: Int)` implements the expected
                            // property, not a parameter of the expected constructor.
                            val declared = element.symbol
                            val symbol = if (declared is KaValueParameterSymbol) {
                                declared.primaryConstructorProperty ?: continue
                            } else declared
                            if (!symbol.isActual) continue
                            val expected = anchor(symbol.getExpectsForActual().singleOrNull()?.psi) ?: continue
                            println(listOf("A", b64(expected.file), expected.offset, b64(fileName), at.offset).joinToString("\t"))
                        }
                    }
                    is KtSimpleNameExpression -> {
                        if (PsiTreeUtil.getParentOfType(element, KtPackageDirective::class.java) != null) continue
                        val token = element.getReferencedNameElement()
                        val role = when {
                            element.parent is KtValueArgumentName -> "named-argument"
                            element.parent is KtUserType -> "type"
                            element is KtOperationReferenceExpression -> "operator"
                            PsiTreeUtil.getParentOfType(element, KtImportDirective::class.java) != null -> "import"
                            else -> "name"
                        }
                        val call = element.parent as? KtCallExpression
                        val uncertain = call?.calleeExpression == element && (element.textOffset in failed ||
                            call.valueArguments.any { it.getArgumentExpression()?.expressionType is KaErrorType })
                        val symbols = if (uncertain) emptyList() else bindings(element)
                        reference(Anchor(fileName, token.textOffset), token.text, role, symbols)
                    }
                    is KDocName -> {
                        val range = element.getNameTextRange()
                        val symbols = element.references.filterIsInstance<KtReference>().flatMap { it.resolveToSymbols() }
                        reference(Anchor(fileName, element.textRange.startOffset + range.startOffset),
                            range.substring(element.text), "kdoc", symbols)
                    }
                    is PsiErrorElement -> println(listOf("E", b64(fileName), element.textOffset, "SYNTAX", b64(element.errorDescription)).joinToString("\t"))
                }
            }
        }
        if (mixed) {
            file.findFacadeClass()?.let { bridge(it) }
            file.declarations.filterIsInstance<KtClassOrObject>().forEach { it.toLightClass()?.let { light -> bridge(light) } }
        }
    }

    fun saveBridge(output: Path) {
        Files.write(output, bridge.filterKeys { it !in ambiguous }.map { (key, at) -> "$key\t${at.file}\t${at.offset}" })
    }
}

fun main(args: Array<String>) {
    if (args.contentEquals(arrayOf("--kinds"))) {
        for (kind in com.sun.source.tree.Tree.Kind.entries) println("java\t${kind.name}")
        for (field in org.jetbrains.kotlin.KtNodeTypes::class.java.fields.sortedBy { it.name }) {
            if (com.intellij.psi.tree.IElementType::class.java.isAssignableFrom(field.type)) println("kotlin\t${field.name}")
        }
        return
    }
    val projects = Files.readAllLines(Path.of(args[0])).map(Path::of)
    val libraries = args[1].split(':').map(Path::of)
    for (project in projects) {
        val paths = Files.readAllLines(project.resolve("files"))
        if (paths.none { it.endsWith(".kt") }) continue
        val root = project.resolve("src").toAbsolutePath().normalize()
        val commonFile = project.resolve("common")
        val commonRoots = if (Files.exists(commonFile)) Files.readAllLines(commonFile) else emptyList()
        val commonPaths = paths.filter { file -> commonRoots.any(file::startsWith) }.toSet()
        val optInsFile = project.resolve("opt-ins")
        val optIns = if (Files.exists(optInsFile)) Files.readAllLines(optInsFile) else emptyList()
        val dependencyFile = project.resolve("dependencies")
        val dependencies = if (Files.exists(dependencyFile)) Files.readString(dependencyFile).split(':').map(Path::of) else emptyList()
        val moduleNameFile = project.resolve("module-name")
        val jvmModuleName = if (Files.exists(moduleNameFile)) Files.readString(moduleNameFile) else "accuracy"
        val settings = LanguageVersionSettingsImpl(
            LanguageVersion.LATEST_STABLE, ApiVersion.LATEST,
            mapOf(AnalysisFlags.optIn to optIns),
            if (commonPaths.isEmpty()) emptyMap() else mapOf(LanguageFeature.MultiPlatformProjects to LanguageFeature.State.ENABLED),
        )
        val disposable = Disposer.newDisposable("accuracy project")
        try {
            val platform = JvmPlatforms.defaultJvmPlatform
            val session = buildStandaloneAnalysisAPISession(disposable) {
                buildKtModuleProvider {
                    this.platform = platform
                    val jdk = addModule(buildKtSdkModule {
                        this.platform = platform
                        libraryName = "jdk"
                        addBinaryRootsFromJdkHome(Path.of(System.getProperty("java.home")), false)
                    })
                    val stdlib = addModule(buildKtLibraryModule {
                        this.platform = platform
                        libraryName = "kotlin"
                        addBinaryRoots(libraries + dependencies)
                    })
                    val common = if (commonPaths.isEmpty()) null else addModule(buildKtSourceModule {
                        this.platform = CommonPlatforms.defaultCommonPlatform
                        moduleName = "accuracy-common"
                        languageVersionSettings = settings
                        addRegularDependency(jdk)
                        addRegularDependency(stdlib)
                        addSourceRoots(commonPaths.map(root::resolve))
                    })
                    addModule(buildKtSourceModule {
                        this.platform = platform
                        moduleName = jvmModuleName
                        addRegularDependency(jdk)
                        addRegularDependency(stdlib)
                        languageVersionSettings = settings
                        if (common == null) addSourceRoot(root)
                        else {
                            addDependsOnDependency(common)
                            addSourceRoots(paths.filter { it !in commonPaths }.map(root::resolve))
                        }
                    })
                }
            }
            println("K\t${project.fileName}")
            ApplicationManager.getApplication().runReadAction {
                val collector = Collector(root)
                val kotlinFiles = session.modulesWithFiles.values.flatten().filterIsInstance<KtFile>().sortedBy { it.virtualFile.path }
                require(kotlinFiles.size == paths.count { it.endsWith(".kt") }) { "Kotlin source membership differs from the manifest" }
                val mixed = paths.any { it.endsWith(".java") }
                for (file in kotlinFiles) collector.collect(file, mixed, commonPaths.isNotEmpty())
                collector.saveBridge(project.resolve("bridge"))
            }
        } finally {
            Disposer.dispose(disposable)
        }
    }
    // Standalone installs an IntelliJ application and starts non-daemon AWT services.
    // Every project has been disposed and its output flushed; the launcher is single-use.
    kotlin.system.exitProcess(0)
}
