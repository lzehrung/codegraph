#include "clang/AST/ASTConsumer.h"
#include "clang/AST/DeclCXX.h"
#include "clang/AST/DeclTemplate.h"
#include "clang/AST/RecursiveASTVisitor.h"
#include "clang/Basic/Diagnostic.h"
#include "clang/Frontend/CompilerInstance.h"
#include "clang/Frontend/FrontendActions.h"
#include "clang/Frontend/MultiplexConsumer.h"
#include "clang/Index/IndexDataConsumer.h"
#include "clang/Index/IndexingAction.h"
#include "clang/Index/IndexingOptions.h"
#include "clang/Index/USRGeneration.h"
#include "clang/Lex/Lexer.h"
#include "clang/Tooling/CompilationDatabase.h"
#include "clang/Tooling/Tooling.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/Path.h"

using namespace clang;
using namespace clang::index;
using llvm::StringRef;
using Array = llvm::json::Array;

static void emit(std::initializer_list<llvm::json::Value> row) {
  llvm::outs() << llvm::json::Value(Array(row)) << '\n';
}

static std::string relative(StringRef file) {
  llvm::SmallString<256> normalized(file);
  llvm::sys::path::remove_dots(normalized, true);
  file = normalized;
  if (file.consume_front("/work/project/")) return file.str();
  return file.starts_with("/") || file.starts_with("..") || file.starts_with("<") ? "" : file.str();
}

struct Place {
  std::string file;
  unsigned offset = 0;
  explicit operator bool() const { return !file.empty(); }
  std::string id() const { return file + ':' + std::to_string(offset); }
};

static SourceLocation written(const SourceManager &sm, SourceLocation loc) {
  while (loc.isMacroID()) {
    if (!sm.isMacroArgExpansion(loc)) return {};
    loc = sm.getImmediateSpellingLoc(loc);
  }
  return loc;
}

static Place place(const SourceManager &sm, SourceLocation loc) {
  loc = written(sm, loc);
  if (!loc.isValid()) return {};
  return {relative(sm.getFilename(loc)), sm.getFileOffset(loc)};
}

static bool has(SymbolRoleSet roles, SymbolRole role) { return roles & static_cast<unsigned>(role); }

static std::string entity(const SourceManager &sm, const NamedDecl *d) {
  if (!d) return "";
  d = cast<NamedDecl>(d->getCanonicalDecl());
  auto p = place(sm, d->getLocation());
  const bool byMacro = !p && place(sm, sm.getExpansionLoc(d->getLocation()));
  // The project can declare once more what a system header or a macro has declared: `struct Box;`. Another part of a
  // namespace is not a place for the first one.
  if (!p && !isa<NamespaceDecl>(d)) {
    for (const auto *again : d->redecls()) {
      const auto *named = dyn_cast<NamedDecl>(again);
      if (!named || !place(sm, named->getLocation())) continue;
      d = named;
      p = place(sm, d->getLocation());
      break;
    }
  }
  const std::string nowhere = byMacro ? "macro:" : "outside:";
  if (!p || (d->isExternallyVisible() &&
      (d->getASTContext().getLangOpts().CPlusPlus || isa<FunctionDecl, VarDecl>(d)))) {
    llvm::SmallString<128> usr;
    if (!generateUSRForDecl(d, usr)) {
      if (!p) return nowhere + usr.str().str();
      // What a class holds belongs to that class, and two programs can each have one of the name.
      const TagDecl *around = nullptr;
      for (const auto *at = d->getDeclContext(); at && at->isRecord(); at = at->getParent()) around = cast<TagDecl>(at);
      if (!around && isa<EnumConstantDecl>(d)) around = dyn_cast<TagDecl>(d->getDeclContext());
      if (const auto *whole = around ? around->getDefinition() : nullptr)
        if (const auto at = place(sm, whole->getLocation())) return usr.str().str() + '\1' + at.id();
      // Two separately built executables can each define the same external
      // name. Keep Clang's own canonical place until the project can join them.
      if (isa<FunctionDecl, VarDecl, FunctionTemplateDecl, VarTemplateDecl>(d))
        return usr.str().str() + '\0' + p.id();
      if (const auto *tag = dyn_cast<TagDecl>(d)) {
        const auto *whole = tag->getDefinition();
        const auto at = whole ? place(sm, whole->getLocation()) : p;
        if (at) return usr.str().str() + '\0' + at.id();
      }
      return usr.str().str();
    }
  }
  return p ? p.id() : nowhere;
}

static const char *kind(const NamedDecl *d, SymbolRoleSet roles) {
  if (isa<NamespaceDecl, NamespaceAliasDecl>(d)) return "namespace";
  if (isa<TemplateTypeParmDecl, NonTypeTemplateParmDecl, TemplateTemplateParmDecl>(d)) return "template-parameter";
  if (isa<LabelDecl>(d)) return "label";
  if (isa<UsingDecl, UsingShadowDecl, UsingEnumDecl>(d)) return "using";
  if (isa<CXXConstructorDecl, CXXDestructorDecl>(d)) return "constructor";
  if (has(roles, SymbolRole::Call)) return "call";
  if (isa<TypeDecl, ClassTemplateDecl, TypeAliasTemplateDecl>(d)) return "type";
  if (isa<FieldDecl, CXXMethodDecl, EnumConstantDecl>(d) || d->getDeclContext()->isRecord()) return "member";
  if (d->getDeclContext()->isFunctionOrMethod() && !isa<FunctionDecl>(d)) return "local";
  return "name";
}

static bool badType(QualType type) { return !type.isNull() && type->containsErrors(); }

class Occurrences : public IndexDataConsumer {
  ASTContext *ctx = nullptr;

public:
  void initialize(ASTContext &context) override { ctx = &context; }

  bool handleDeclOccurrence(const Decl *decl, SymbolRoleSet roles, ArrayRef<SymbolRelation> relations,
                            SourceLocation loc, ASTNodeInfo node) override {
    const auto *d = dyn_cast<NamedDecl>(decl);
    if (!d) return true;
    const auto &sm = ctx->getSourceManager();
    const auto p = place(sm, loc);
    if (!p) return true;
    const bool definition = has(roles, SymbolRole::Declaration) || has(roles, SymbolRole::Definition);
    if (has(roles, SymbolRole::Implicit) || (definition && d->isImplicit())) return true;
    // Nobody writes the name of a constructor in front of a value that is turned into another one on its way. For
    // `kit::Row(1)` Clang reports it at `kit`.
    if (const auto *made = dyn_cast_or_null<CXXConstructExpr>(node.OrigE)) {
      if (made->getNumArgs() && made->getArg(0)->getBeginLoc() == made->getBeginLoc()) return true;
      const auto next = Lexer::findNextToken(written(sm, loc), sm, ctx->getLangOpts());
      if (next && next->is(tok::coloncolon)) return true;
    }
    const auto *value = dyn_cast<ValueDecl>(d);
    if (d->isInvalidDecl() || (node.OrigD && node.OrigD->isInvalidDecl()) ||
        (node.OrigE && (node.OrigE->containsErrors() || badType(node.OrigE->getType()))) ||
        (value && badType(value->getType()))) {
      emit({"?", p.file, p.offset, "error-type"});
      return true;
    }
    auto id = entity(sm, d);
    const char *event = "U";
    if (definition) event = has(roles, SymbolRole::Definition) ? "B" : "D";
    emit({event, p.file, p.offset, id, kind(d, roles)});
    if (id.empty()) return true;
    for (const auto &relation : relations) {
      for (auto [role, name] : {std::pair{SymbolRole::RelationOverrideOf, "override"},
                                {SymbolRole::RelationSpecializationOf, "specialization"},
                                {SymbolRole::RelationBaseOf, "base"}}) {
        if (has(relation.Roles, role)) {
          if (const auto *related = dyn_cast<NamedDecl>(relation.RelatedSymbol))
            emit({"R", name, id, entity(sm, related)});
        }
      }
    }
    if (const auto *ctor = dyn_cast<CXXConstructorDecl>(d))
      emit({"R", "constructor", id, entity(sm, ctor->getParent())});
    if (const auto *shadow = dyn_cast<UsingShadowDecl>(d))
      emit({"R", "using", id, entity(sm, shadow->getTargetDecl())});
    if (isa<FunctionDecl, FunctionTemplateDecl>(d))
      emit({"O", id, d->isExternallyVisible()
                         ? entity(sm, dyn_cast<NamedDecl>(Decl::castFromDeclContext(d->getDeclContext())))
                         : p.file, d->getNameAsString()});
    return true;
  }
};

class WrittenNames : public ASTConsumer, public RecursiveASTVisitor<WrittenNames> {
  const SourceManager &sm;

  void label(SourceLocation loc, const LabelDecl *decl, const char *role) {
    const auto at = place(sm, loc);
    const auto target = place(sm, decl->getLocation());
    if (at && target) emit({role, at.file, at.offset, target.id(), "label"});
  }

public:
  explicit WrittenNames(const SourceManager &source) : sm(source) {}
  void HandleTranslationUnit(ASTContext &ctx) override { TraverseDecl(ctx.getTranslationUnitDecl()); }
  bool TraverseDecl(Decl *d) {
    if (d && !isa<TranslationUnitDecl>(d) && !place(sm, sm.getExpansionLoc(d->getLocation()))) return true;
    return RecursiveASTVisitor::TraverseDecl(d);
  }
  bool VisitCXXConstructorDecl(CXXConstructorDecl *decl) {
    if (!decl->isImplicit() && !decl->isInvalidDecl()) {
      const auto at = place(sm, decl->getLocation());
      if (at) {
        const auto id = entity(sm, decl);
        emit({decl->isThisDeclarationADefinition() ? "B" : "D", at.file, at.offset, id, "constructor"});
        emit({"R", "constructor", id, entity(sm, decl->getParent())});
      }
    }
    return true;
  }
  bool VisitTagDecl(TagDecl *decl) {
    // A tag introduced by `typedef struct Tag ...` can be a declaration
    // without a standalone declaration statement.
    const auto at = place(sm, decl->getLocation());
    if (at && decl->getIdentifier() && !decl->isImplicit() && !decl->isInvalidDecl())
      emit({decl->isThisDeclarationADefinition() ? "B" : "D", at.file, at.offset, entity(sm, decl), "type"});
    return true;
  }
  bool VisitUsingDecl(UsingDecl *decl) {
    const auto at = place(sm, decl->getLocation());
    if (!at || decl->isInvalidDecl()) return true;
    for (auto *shadow : decl->shadows()) {
      const auto id = entity(sm, shadow->getTargetDecl());
      emit({"U", at.file, at.offset, id, "using"});
      emit({"A", "using", at.file, at.offset, id});
    }
    return true;
  }
  bool VisitClassTemplateSpecializationDecl(ClassTemplateSpecializationDecl *decl) {
    const auto at = place(sm, decl->getLocation());
    if (at && !decl->isInvalidDecl() && decl->getSpecializationKind() == TSK_ExplicitSpecialization) {
      const auto id = entity(sm, decl);
      emit({"D", at.file, at.offset, id, "type"});
      emit({"R", "specialization", id, entity(sm, decl->getSpecializedTemplate())});
    }
    return true;
  }
  // `Row(1, 2)` names the class, or another name of it, as much as the constructor.
  bool names(const TypeSourceInfo *written) {
    TypeLoc loc = written->getTypeLoc().getUnqualifiedLoc();
    if (const auto elaborated = loc.getAs<ElaboratedTypeLoc>()) loc = elaborated.getNamedTypeLoc();
    const NamedDecl *named = written->getType()->getAsCXXRecordDecl();
    if (const auto *special = dyn_cast_or_null<ClassTemplateSpecializationDecl>(named)) named = special->getSpecializedTemplate();
    if (const auto alias = loc.getAs<TypedefTypeLoc>()) named = alias.getTypedefNameDecl();
    const auto at = place(sm, loc.getBeginLoc());
    if (at && named) emit({"U", at.file, at.offset, entity(sm, named), "type"});
    return true;
  }
  bool VisitCXXTemporaryObjectExpr(CXXTemporaryObjectExpr *made) { return names(made->getTypeSourceInfo()); }
  bool VisitCXXFunctionalCastExpr(CXXFunctionalCastExpr *made) { return names(made->getTypeInfoAsWritten()); }
  bool VisitCXXNewExpr(CXXNewExpr *made) { return names(made->getAllocatedTypeSourceInfo()); }
  // Among the functions that a template could call, some do not take as many arguments.
  bool VisitCallExpr(CallExpr *call) {
    const auto *callee = dyn_cast<OverloadExpr>(call->getCallee()->IgnoreParens());
    const auto packed = [](const Expr *arg) { return isa<PackExpansionExpr>(arg); };
    if (!callee || llvm::any_of(call->arguments(), packed)) return true;
    const auto at = place(sm, callee->getNameLoc());
    for (const auto *each : callee->decls()) {
      const auto *function = dyn_cast_or_null<FunctionDecl>(each->getUnderlyingDecl()->getAsFunction());
      if (!at || !function) continue;
      const bool most = function->isVariadic() ||
                        llvm::any_of(function->parameters(), [](const ParmVarDecl *own) { return own->isParameterPack(); });
      const auto count = call->getNumArgs();
      if (count < function->getMinRequiredArguments() || (!most && count > function->getNumParams()))
        emit({"N", at.file, at.offset, entity(sm, each->getUnderlyingDecl())});
    }
    return true;
  }
  bool VisitLabelStmt(LabelStmt *labelStmt) {
    label(labelStmt->getIdentLoc(), labelStmt->getDecl(), "D");
    return true;
  }
  bool VisitGotoStmt(GotoStmt *stmt) {
    label(stmt->getLabelLoc(), stmt->getLabel(), "U");
    return true;
  }
  bool VisitAddrLabelExpr(AddrLabelExpr *expr) {
    label(expr->getLabelLoc(), expr->getLabel(), "U");
    return true;
  }
};

class Preprocessing : public PPCallbacks {
  const SourceManager &sm;

  void macro(const Token &tok, const MacroInfo *info, const char *event) {
    const auto at = place(sm, tok.getLocation());
    if (!at) return;
    if (!info) {
      emit({"?", at.file, at.offset, "undefined-macro"});
      return;
    }
    const auto target = place(sm, info->getDefinitionLoc());
    emit({event, at.file, at.offset, target ? target.id() : "", "macro"});
  }

public:
  explicit Preprocessing(const SourceManager &source) : sm(source) {}
  void MacroDefined(const Token &tok, const MacroDirective *md) override { macro(tok, md->getMacroInfo(), "D"); }
  void MacroExpands(const Token &tok, const MacroDefinition &md, SourceRange, const MacroArgs *) override {
    macro(tok, md.getMacroInfo(), "U");
  }
  void MacroUndefined(const Token &tok, const MacroDefinition &md, const MacroDirective *) override {
    macro(tok, md.getMacroInfo(), "U");
  }
  void Defined(const Token &tok, const MacroDefinition &md, SourceRange) override { macro(tok, md.getMacroInfo(), "U"); }
  void Ifdef(SourceLocation, const Token &tok, const MacroDefinition &md) override { macro(tok, md.getMacroInfo(), "U"); }
  void Ifndef(SourceLocation, const Token &tok, const MacroDefinition &md) override { macro(tok, md.getMacroInfo(), "U"); }
  void SourceRangeSkipped(SourceRange range, SourceLocation) override {
    const auto start = place(sm, range.getBegin());
    const auto end = place(sm, range.getEnd());
    if (start && start.file == end.file) emit({"S", start.file, start.offset, end.offset});
  }
  void FileChanged(SourceLocation loc, FileChangeReason reason, SrcMgr::CharacteristicKind, FileID) override {
    if (reason != EnterFile) return;
    if (const auto at = place(sm, loc)) emit({"F", at.file});
  }
  void InclusionDirective(SourceLocation, const Token &, StringRef name, bool, CharSourceRange range,
                          OptionalFileEntryRef file, StringRef, StringRef, const Module *, bool,
                          SrcMgr::CharacteristicKind) override {
    const auto at = place(sm, range.getBegin());
    if (!at) return;
    if (!file) emit({"?", at.file, at.offset + 1, "missing-include"});
    emit({"I", at.file, at.offset + 1, name, file ? relative(file->getName()) : "", bool(file)});
  }
};

class Action : public ASTFrontendAction {
  std::unique_ptr<ASTConsumer> CreateASTConsumer(CompilerInstance &ci, StringRef) override {
    IndexingOptions opts;
    opts.IndexFunctionLocals = true;
    opts.IndexParametersInDeclarations = true;
    opts.IndexTemplateParameters = true;
    opts.IndexMacros = false;
    opts.ShouldTraverseDecl = [&sm = ci.getSourceManager()](const Decl *d) {
      return bool(place(sm, sm.getExpansionLoc(d->getLocation())));
    };
    ci.getPreprocessor().addPPCallbacks(std::make_unique<Preprocessing>(ci.getSourceManager()));
    std::vector<std::unique_ptr<ASTConsumer>> consumers;
    consumers.push_back(createIndexingASTConsumer(std::make_shared<Occurrences>(), opts, ci.getPreprocessorPtr()));
    consumers.push_back(std::make_unique<WrittenNames>(ci.getSourceManager()));
    return std::make_unique<MultiplexConsumer>(std::move(consumers));
  }
};

class Diagnostics : public DiagnosticConsumer {
  void HandleDiagnostic(DiagnosticsEngine::Level level, const Diagnostic &info) override {
    if (level < DiagnosticsEngine::Error) return;
    llvm::SmallString<256> message;
    info.FormatDiagnostic(message);
    Place at;
    if (info.hasSourceManager()) {
      const auto &sm = info.getSourceManager();
      at = place(sm, sm.getExpansionLoc(info.getLocation()));
    }
    emit({"E", at.file, at.offset, message.str()});
  }
};

static int lex(int argc, char **argv) {
  for (int i = 2; i < argc; ++i) {
    const StringRef file(argv[i]);
    auto buffer = llvm::MemoryBuffer::getFile(file);
    if (!buffer) return 2;
    const auto source = (*buffer)->getBuffer();
    LangOptions lang;
    lang.CPlusPlus = !file.ends_with(".c");
    lang.CPlusPlus11 = lang.CPlusPlus;
    lang.CPlusPlus20 = lang.CPlusPlus;
    lang.C99 = !lang.CPlusPlus;
    lang.C11 = lang.C99;
    IdentifierTable ids(lang);
    Lexer lexer(SourceLocation(), lang, source.begin(), source.begin(), source.end());
    Token token;
    bool directive = false;
    do {
      lexer.LexFromRawLexer(token);
      if (token.is(tok::raw_identifier)) {
        const auto name = token.getRawIdentifier();
        const auto &id = ids.get(name);
        if (!id.isKeyword(lang) && !(directive && id.getPPKeywordID() != tok::pp_not_keyword))
          emit({"L", file, unsigned(name.begin() - source.begin()), name});
      }
      directive = token.is(tok::hash) && token.isAtStartOfLine();
    } while (!token.is(tok::eof));
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 3) return 2;
  if (StringRef(argv[1]) == "--lex") return lex(argc, argv);
  std::vector<std::string> flags(argv + 2, argv + argc);
  tooling::FixedCompilationDatabase db("/work/project", flags);
  tooling::ClangTool tool(db, {argv[1]});
  Diagnostics diagnostics;
  tool.setDiagnosticConsumer(&diagnostics);
  return tool.run(tooling::newFrontendActionFactory<Action>().get());
}
