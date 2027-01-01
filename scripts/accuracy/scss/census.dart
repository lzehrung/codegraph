import 'dart:convert';
import 'dart:io';
import 'package:sass/sass.dart' as sass;
import 'package:sass/src/ast/sass.dart';
import 'package:sass/src/ast/selector.dart';
import 'package:sass/src/truth.dart' as truth;
import 'package:sass/src/visitor/recursive_ast.dart';
import 'package:sass/src/visitor/recursive_statement.dart';
import 'package:source_span/source_span.dart';

class Census with RecursiveStatementVisitor, RecursiveAstVisitor {
  void declare(String kind, FileSpan span) => truth.record(kind, span, span);
  void reference(String kind, SassReference node) {
    truth.record(kind, node.nameSpan);
    if (node.namespaceSpan case var span?) truth.record('namespace', span);
  }

  @override
  void visitVariableDeclaration(VariableDeclaration node) {
    reference('variable', node);
    super.visitVariableDeclaration(node);
  }

  @override
  void visitVariableExpression(VariableExpression node) => reference('variable', node);

  @override
  void visitFunctionExpression(FunctionExpression node) {
    reference('function', node);
    super.visitFunctionExpression(node);
  }

  @override
  void visitIncludeRule(IncludeRule node) {
    reference('mixin', node);
    super.visitIncludeRule(node);
  }

  @override
  void visitArgumentList(ArgumentList invocation) {
    for (var span in invocation.namedSpans.values) {
      truth.record('argument', truth.word(span));
    }
    super.visitArgumentList(invocation);
  }

  @override
  void visitCallableDeclaration(CallableDeclaration node) {
    if (node is MixinRule) declare('mixin', node.nameSpan);
    if (node is FunctionRule) declare('function', node.nameSpan);
    for (var parameter in node.parameters.parameters) {
      declare('parameter', parameter.nameSpan);
    }
    if (truth.restName(node.parameters) case var rest?) declare('parameter', rest);
    super.visitCallableDeclaration(node);
  }

  @override
  void visitForRule(ForRule node) {
    for (var span in truth.loopNames(node.span, node.from.span, 1)) {
      declare('loop', span);
    }
    super.visitForRule(node);
  }

  @override
  void visitEachRule(EachRule node) {
    for (var span in truth.loopNames(node.span, node.list.span, node.variables.length)) {
      declare('loop', span);
    }
    super.visitEachRule(node);
  }

  @override
  void visitUseRule(UseRule node) {
    var url = truth.insideQuotes(node.urlSpan);
    truth.record('include', url);
    if (truth.alias(node) case var span? when span.start.offset != url.start.offset) {
      declare('namespace', span);
    }
    for (var variable in node.configuration) {
      truth.record('configuration', variable.nameSpan);
    }
    super.visitUseRule(node);
  }

  @override
  void visitForwardRule(ForwardRule node) {
    truth.record('include', truth.insideQuotes(node.urlSpan));
    for (var span in truth.forwardNames(node)) truth.record('forward', span);
    for (var variable in node.configuration) {
      truth.record('configuration', variable.nameSpan);
    }
    super.visitForwardRule(node);
  }

  @override
  void visitImportRule(ImportRule node) {
    for (var import in node.imports) {
      if (import is DynamicImport) truth.record('include', truth.insideQuotes(import.span));
    }
    super.visitImportRule(node);
  }

  @override
  void visitStyleRule(StyleRule node) {
    if (node.parsedSelector case var selector?) visitSelectorList(selector);
    super.visitStyleRule(node);
  }

  void selector(String kind, FileSpan span, Interpolation name) {
    if (name.isPlain) {
      declare(kind, span);
    } else if (name.initialPlain.isNotEmpty) {
      truth.record(kind, span.subspan(0, 1 + name.initialPlain.length));
    }
  }

  @override
  void visitPlaceholderSelector(InterpolatedPlaceholderSelector node) {
    selector('placeholder', node.span, node.name);
    super.visitPlaceholderSelector(node);
  }

  @override
  void visitClassSelector(InterpolatedClassSelector node) {
    selector('class', node.span, node.name);
    super.visitClassSelector(node);
  }

  @override
  void visitIDSelector(InterpolatedIDSelector node) {
    selector('id', node.span, node.name);
    super.visitIDSelector(node);
  }

  @override
  void visitExtendRule(ExtendRule node) {
    var span = node.selector.span;
    if (node.selector.isPlain) {
      try {
        var parsed = SelectorList.parse(span.text);
        for (var component in parsed.components) {
          var simple = component.singleCompound?.singleSimple;
          if (simple is PlaceholderSelector || simple is ClassSelector || simple is IDSelector) {
            truth.record('extend', span.subspan(simple!.span.start.offset, simple.span.end.offset));
          }
        }
      } on sass.SassException {
        // The evaluator reports malformed selectors where it reaches them.
      }
    } else if (RegExp(r'^[%.#][-\w]+').firstMatch(span.text) case var prefix?) {
      truth.record('extend', span.subspan(0, prefix.end));
    }
    super.visitExtendRule(node);
  }
}

void main() {
  var request = jsonDecode(stdin.readLineSync()!) as Map<String, dynamic>;
  var errors = <String, Object?>{};
  var css = <String, String>{};
  var all = <Object?>[];
  var census = Census();
  for (var file in (request['files'] as List).cast<String>()) {
    var source = File(file).readAsStringSync();
    var url = File(file).absolute.uri;
    try {
      var sheet = Stylesheet.parse(source, sass.Syntax.scss, url: url, parseSelectors: true);
      sheet.accept(census);
    } on sass.SassException {
      try {
        Stylesheet.parse(source, sass.Syntax.scss, url: url).accept(census);
      } on sass.SassException catch (e) {
        errors[file] = [e.message, truth.place(e.span)];
      }
    }
  }
  all.addAll(truth.events);
  for (var root in (request['roots'] as List).cast<String>()) {
    truth.clearEvents();
    try {
      css[root] = sass.compile(root, logger: sass.Logger.quiet,
          style: sass.OutputStyle.compressed,
          loadPaths: (request['paths'] as List).cast<String>()).css;
      for (var event in truth.events) {
        if (event.first == 'emitted-class' || event.first == 'emitted-compose') {
          event[3] = root;
        }
      }
      all.addAll(truth.events);
    } on sass.SassException catch (e) {
      errors[root] = [e.message, truth.place(e.span)];
    }
  }
  stdout.writeln(jsonEncode({'events': all, 'errors': errors, 'css': css}));
}
