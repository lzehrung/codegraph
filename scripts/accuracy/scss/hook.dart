// Loaded into the pinned synchronous Dart Sass compiler, not the project.
import 'package:source_span/source_span.dart';
import 'ast/node.dart';
import 'ast/sass.dart';
import 'ast/selector.dart';
import 'callable.dart';
import 'module.dart';
import 'util/span.dart';

final events = <List<Object?>>[];
final _seen = <String>{};
final _origins = Expando<FileSpan>();

void clearEvents() {
  events.clear();
  _seen.clear();
}

List<Object?>? place(FileSpan? span) => span == null ? null : [
  span.sourceUrl?.toString(), span.start.offset, span.end.offset, span.text,
];

void record(String role, FileSpan from, [FileSpan? to, String? state]) {
  if (from.sourceUrl?.scheme != 'file' || from.length == 0) return;
  var key = '${from.sourceUrl}:${from.start.offset}:$role:${to?.sourceUrl}:${to?.start.offset}:$state';
  if (_seen.add(key)) events.add([role, place(from), place(to), state]);
}

FileSpan? origin(AstNode? node) => node == null ? null : _origins[node];

// Keep the original value span intact for Sass's own diagnostics and CSS.
AstNode withOrigin(AstNode value, FileSpan where) {
  var source = value.span;
  var wrapper = AstNode.fake(() => source);
  _origins[wrapper] = where;
  return wrapper;
}

AstNode assign(AstNode next, AstNode? previous) {
  var written = origin(next);
  if (written == null) return next;
  var existing = origin(previous);
  record('variable', written, existing ?? written);
  return existing == null ? next : withOrigin(next, existing);
}

FileSpan word(FileSpan span) => span.initialIdentifier(includeLeading: span.text.startsWith(r'$') ? 1 : 0);
FileSpan? callableName(Object? callable) => switch (callable) {
  UserDefinedCallable(declaration: SassDeclaration def) => def.nameSpan,
  _ => null,
};

FileSpan insideQuotes(FileSpan span) => span.subspan(1, span.length - 1);
FileSpan? alias(UseRule node) {
  if (node.namespace == null) return null;
  var start = node.urlSpan.end.offset - node.span.start.offset;
  var match = RegExp(r'^\s+as\s+([-\w\u0080-\uffff]+)').firstMatch(node.span.text.substring(start));
  if (match == null) return insideQuotes(node.urlSpan);
  var end = start + match.end;
  return node.span.subspan(end - match[1]!.length, end);
}

void namespace(SassReference node, AstNode? load) {
  if (node.namespaceSpan case var reference?) {
    record('namespace', reference, load is UseRule ? alias(load) : null);
  }
}

void load(SassDependency node, Uri? url) {
  record('include', insideQuotes(node.urlSpan), null, url?.toString() ?? 'outside');
}

Iterable<FileSpan> forwardNames(ForwardRule rule) sync* {
  var variables = rule.shownVariables ?? rule.hiddenVariables;
  if (variables == null) return;
  var calls = (rule.shownMixinsAndFunctions ?? rule.hiddenMixinsAndFunctions)!;
  var start = rule.urlSpan.end.offset - rule.span.start.offset;
  var tail = rule.span.text.substring(start);
  var clause = RegExp(r'\b(?:show|hide)\s+([^;(]+?)(?:\bwith\s*$|$)').firstMatch(tail);
  if (clause == null) clause = RegExp(r'\b(?:show|hide)\s+([^;(]+)').firstMatch(tail);
  if (clause == null) return;
  var list = clause[1]!;
  var offset = start + tail.indexOf(list, clause.start + 'show '.length);
  for (var match in RegExp(r'/\*[\s\S]*?\*/|//[^\n]*|\$?[-\w\u0080-\uffff]+').allMatches(list)) {
    var name = match[0]!;
    if (name.startsWith('/')) continue;
    var isVariable = name.startsWith(r'$');
    if ((isVariable ? variables : calls).contains((isVariable ? name.substring(1) : name).replaceAll('_', '-'))) {
      yield rule.span.subspan(offset + match.start, offset + match.end);
    }
  }
}

void forward(ForwardRule rule, Module<Callable> module) {
  load(rule, module.url);
  for (var written in forwardNames(rule)) {
    var name = written.text.replaceAll('_', '-');
    var isVariable = name.startsWith(r'$');
    if (isVariable) name = name.substring(1);
    if (rule.prefix case var prefix?) {
      if (!name.startsWith(prefix)) continue;
      name = name.substring(prefix.length);
    }
    if (isVariable) {
      if (origin(module.variableNodes[name]) case var target?) record('forward', written, target);
    } else {
      for (var callable in [module.functions[name], module.mixins[name]]) {
        if (callableName(callable) case var target?) record('forward', written, target);
      }
    }
  }
}

List<FileSpan> loopNames(FileSpan span, FileSpan expression, int count) {
  var prefix = span.subspan(0, expression.start.offset - span.start.offset);
  return RegExp(r'/\*[\s\S]*?\*/|//[^\n]*|\$[-\w\u0080-\uffff]+').allMatches(prefix.text)
    .where((m) => m[0]!.startsWith(r'$')).take(count)
    .map((m) => prefix.subspan(m.start, m.end)).toList();
}

void emittedClasses(SelectorList list) {
  for (var complex in list.components) {
    for (var component in complex.components) {
      for (var simple in component.selector.components) {
        if (simple is ClassSelector) record('emitted-class', simple.span);
        if (simple is PseudoSelector && simple.name != 'global' && simple.selector != null) {
          emittedClasses(simple.selector!);
        }
      }
    }
  }
}

FileSpan? restName(ParameterList parameters) {
  if (parameters.restParameter == null) return null;
  var span = parameters.span;
  var matches = RegExp(r'\$[-\w\u0080-\uffff]+(?=\s*\.\.\.)').allMatches(span.text);
  if (matches.isEmpty) return null;
  var match = matches.last;
  return span.subspan(match.start, match.end);
}
