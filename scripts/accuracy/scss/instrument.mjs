import fs from "node:fs";

// Exact anchors make changes in the upstream evaluator fail the image build.
function patch(file, edits) {
  const path = `lib/src/${file}.dart`;
  let text = fs.readFileSync(path, "utf8");
  const at = text.indexOf("import ");
  const relative = file.includes("/") ? "../" : "";
  text = `${text.slice(0, at)}import '${relative}truth.dart' as truth;\n${text.slice(at)}`;
  for (const [from, to, count = 1] of edits) {
    if (text.split(from).length !== count + 1) throw new Error(`Sass hook drift in ${file}: ${from}`);
    text = text.replaceAll(from, () => to);
  }
  fs.writeFileSync(path, text);
}
fs.copyFileSync("hook.dart", "lib/src/truth.dart");
patch("environment", [
  [
    "  Value? getVariable(String name,",
    "  AstNode? truthNamespace(String name) => _namespaceNodes[name];\n\n  Value? getVariable(String name,",
  ],
  [
    "    _variableNodes.first[name] = nodeWithSpan;",
    "    _variableNodes.first[name] = truth.assign(nodeWithSpan, _variableNodes.first[name]);",
  ],
  [
    "    _variableNodes[index][name] = nodeWithSpan;\n  }\n\n  /// Sets the variable",
    "    _variableNodes[index][name] = truth.assign(nodeWithSpan, _variableNodes[index][name]);\n  }\n\n  /// Sets the variable",
  ],
  [
    "    _environment._variableNodes.first[name] = nodeWithSpan;",
    "    final nodes = _environment._variableNodes.first;\n    nodes[name] = truth.assign(nodeWithSpan, nodes[name]);",
  ],
]);
patch("visitor/evaluate", [
  [
    "  Value? visitVariableDeclaration(VariableDeclaration node) {",
    `  Value? visitVariableDeclaration(VariableDeclaration node) {
    if (node.namespace case var ns?) truth.namespace(node, _environment.truthNamespace(ns));`,
  ],
  ["              override.assignmentNode,", `              truth.withOrigin(override.assignmentNode, node.nameSpan),`],
  [
    "          return null;\n        }\n      }\n\n      var value = _addExceptionSpan(",
    `          if (override.configurationSpan case var span?) {
            truth.record('configuration', truth.word(span), node.nameSpan);
          }
          return null;
        }
      }

      var value = _addExceptionSpan(`,
  ],
  [
    "      if (value != null && value != sassNull) return null;",
    `      if (value != null && value != sassNull) {
        if (truth.origin(_environment.getVariableNode(node.name, namespace: node.namespace)) case var target?) {
          truth.record('variable', node.nameSpan, target);
        }
        return null;
      }`,
  ],
  [
    "        _expressionNode(node.expression),\n        namespace: node.namespace,",
    `        truth.withOrigin(_expressionNode(node.expression), node.nameSpan),
        namespace: node.namespace,`,
  ],
  [
    '    if (result != null) return result;\n    throw _exception("Undefined variable.", node.span);',
    `    if (result != null) {
      var target = truth.origin(_environment.getVariableNode(node.name, namespace: node.namespace));
      truth.record('variable', node.nameSpan, target);
      if (node.namespace case var ns?) truth.namespace(node, _environment.truthNamespace(ns));
      return result;
    }
    throw _exception("Undefined variable.", node.span);`,
  ],
  [
    "    if (node.originalName.startsWith('--') &&\n        mixin",
    `    if (mixin != null) truth.record('mixin', node.nameSpan, truth.callableName(mixin), mixin is UserDefinedCallable ? null : 'outside');
    if (node.namespace case var ns?) truth.namespace(node, _environment.truthNamespace(ns));
    if (node.originalName.startsWith('--') &&
        mixin`,
  ],
  [
    "    if (function == null || node.originalName.startsWith('--')) {",
    `    var defined = function is UserDefinedCallable && !node.originalName.startsWith('--');
    if (function != null || node.namespace == null) {
      truth.record('function', node.nameSpan, defined ? truth.callableName(function) : null, defined ? null : 'outside');
    }
    if (node.namespace case var ns?) truth.namespace(node, _environment.truthNamespace(ns));
    if (function == null || node.originalName.startsWith('--')) {`,
  ],
  [
    "    var evaluated = _evaluateArguments(arguments);\n\n    var name = callable.name;",
    `    var evaluated = _evaluateArguments(arguments);
    for (var parameter in callable.declaration.parameters.parameters) {
      if (arguments.namedSpans[parameter.name.toCssIdentifier()] case var span?) {
        truth.record('argument', truth.word(span), parameter.nameSpan);
      }
    }

    var name = callable.name;`,
  ],
  [
    "              evaluated.positionalNodes[i],",
    "              truth.withOrigin(evaluated.positionalNodes[i], parameters[i].nameSpan),",
  ],
  [
    "              evaluated.namedNodes[nameIdent] ??\n                  _expressionNode(parameter.defaultValue!),",
    `              truth.withOrigin(evaluated.namedNodes[nameIdent] ??
                  _expressionNode(parameter.defaultValue!), parameter.nameSpan),`,
  ],
  [
    "              argumentList,\n              nodeWithSpan,",
    `              argumentList,
              switch (truth.restName(callable.declaration.parameters)) {
                var span? => truth.withOrigin(nodeWithSpan, span),
                null => nodeWithSpan,
              },`,
  ],
  [
    "    var nodeWithSpan = _expressionNode(node.list);",
    `    var nodeWithSpan = _expressionNode(node.list);
    var spans = truth.loopNames(node.span, node.list.span, node.variables.length);
    var origins = [for (var i = 0; i < node.variables.length; i++)
      if (i < spans.length) truth.withOrigin(nodeWithSpan, spans[i]) else nodeWithSpan];`,
  ],
  ["        nodeWithSpan,\n      ),\n      var variables", "        origins.first,\n      ),\n      var variables"],
  [
    "        nodeWithSpan,\n      ),\n    };\n    return _environment.scope",
    "        origins,\n      ),\n    };\n    return _environment.scope",
  ],
  [
    "    AstNode nodeWithSpan,\n  ) {\n    var list = value.asList;",
    "    List<AstNode> origins,\n  ) {\n    var list = value.asList;",
  ],
  ["variables[i], list[i], nodeWithSpan", "variables[i], list[i], origins[i]"],
  ["variables[i], sassNull, nodeWithSpan", "variables[i], sassNull, origins[i]"],
  [
    "      var nodeWithSpan = _expressionNode(node.from);",
    `      var nodeWithSpan = _expressionNode(node.from);
      var spans = truth.loopNames(node.span, node.from.span, 1);
      if (spans.isNotEmpty) nodeWithSpan = truth.withOrigin(nodeWithSpan, spans.first);`,
  ],
  [
    "      _environment.addModule(module, node, namespace: node.namespace);",
    `      _environment.addModule(module, node, namespace: node.namespace);
      truth.load(node, module.url);`,
  ],
  [
    "        _environment.forwardModule(module, node);",
    "        _environment.forwardModule(module, node);\n        truth.forward(node, module);",
    2,
  ],
  [
    "      var url = stylesheet.span.sourceUrl;",
    "      var url = stylesheet.span.sourceUrl;\n      truth.load(import, url);",
  ],
  [
    "      var value = expression.accept(this);\n      if (!value.isBlank ||",
    `      var value = expression.accept(this);
      if (name.value == 'composes' || name.value == 'composes-with') {
        var owner = _styleRule?.originalSelector.components.singleOrNull?.singleCompound?.singleSimple;
        if (owner is ClassSelector) truth.record('emitted-compose', expression.span, owner.span);
      }
      if (!value.isBlank ||`,
  ],
  [
    "      plainCss: _stylesheet.plainCss,\n      logger: _logger,\n    );\n\n    var merge = switch (_styleRule) {",
    "      plainCss: _stylesheet.plainCss,\n      logger: _logger,\n    );\n\n    truth.emittedClasses(parsedSelector);\n    var merge = switch (_styleRule) {",
  ],
]);
patch("extend/extension_store", [
  [
    "      targetsUsed?.add(simple);",
    `      targetsUsed?.add(simple);
      if (_mode == .normal && (simple is PlaceholderSelector || simple is ClassSelector || simple is IDSelector)) {
        for (var extension in extensionsForSimple.values) {
          truth.record('extend', extension.target.span, simple.span);
        }
      }`,
  ],
]);
