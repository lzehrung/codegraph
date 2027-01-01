import Foundation
import SwiftParser
import SwiftSyntax

final class Anchors: SyntaxVisitor {
    var parameters: [[Int]] = []
    var labels: [[Int]] = []
    var macros: [Range<Int>] = []
    var moduleImports: Set<Int> = []

    private func offset(_ token: TokenSyntax) -> Int { token.positionAfterSkippingLeadingTrivia.utf8Offset }
    private func args(_ name: TokenSyntax, _ params: FunctionParameterListSyntax) {
        for param in params where param.firstName.text != "_" {
            parameters.append([offset(name), offset(param.firstName)])
        }
    }
    override func visit(_ node: FunctionDeclSyntax) -> SyntaxVisitorContinueKind {
        args(node.name, node.signature.parameterClause.parameters)
        return .visitChildren
    }
    override func visit(_ node: InitializerDeclSyntax) -> SyntaxVisitorContinueKind {
        args(node.initKeyword, node.signature.parameterClause.parameters)
        return .visitChildren
    }
    override func visit(_ node: FunctionCallExprSyntax) -> SyntaxVisitorContinueKind {
        let base = node.calledExpression.as(DeclReferenceExprSyntax.self)?.baseName
            ?? node.calledExpression.as(MemberAccessExprSyntax.self)?.declName.baseName
            ?? node.calledExpression.as(GenericSpecializationExprSyntax.self)?.expression.lastToken(viewMode: .sourceAccurate)
        if let base {
            for argument in node.arguments {
                if let label = argument.label { labels.append([offset(base), offset(label)]) }
            }
            for trailing in node.additionalTrailingClosures {
                labels.append([offset(base), offset(trailing.label)])
            }
        }
        return .visitChildren
    }
    private func opaque(_ node: some SyntaxProtocol) -> SyntaxVisitorContinueKind {
        macros.append(node.positionAfterSkippingLeadingTrivia.utf8Offset..<node.endPositionBeforeTrailingTrivia.utf8Offset)
        return .skipChildren
    }
    override func visit(_ node: MacroExpansionExprSyntax) -> SyntaxVisitorContinueKind { opaque(node) }
    override func visit(_ node: MacroExpansionDeclSyntax) -> SyntaxVisitorContinueKind { opaque(node) }
    override func visit(_ node: ImportDeclSyntax) -> SyntaxVisitorContinueKind {
        if let first = node.path.first { moduleImports.insert(offset(first.name)) }
        return .visitChildren
    }
}

let encoder = JSONSerialization.WritingOptions.sortedKeys
for file in CommandLine.arguments.dropFirst() {
    let source = try String(contentsOfFile: file, encoding: .utf8)
    let tree = Parser.parse(source: source)
    let anchors = Anchors(viewMode: .sourceAccurate)
    anchors.walk(tree)
    var names: [[Any]] = []
    var macro = 0
    for token in tree.tokens(viewMode: .sourceAccurate) {
        let start = token.positionAfterSkippingLeadingTrivia.utf8Offset
        while macro < anchors.macros.count && anchors.macros[macro].upperBound <= start { macro += 1 }
        let hidden = macro < anchors.macros.count && anchors.macros[macro].contains(start)
        let role: String
        switch token.tokenKind {
        case .identifier, .dollarIdentifier: role = "name"
        case .binaryOperator, .prefixOperator, .postfixOperator: role = "operator"
        case .keyword(.`init`), .keyword(.deinit), .keyword(.subscript), .keyword(.self), .keyword(.Self), .keyword(.super): role = "language-name"
        default: continue
        }
        names.append([start, token.text, hidden ? "macro" : (anchors.moduleImports.contains(start) ? "import" : role)])
    }
    let row: [String: Any] = ["file": file, "names": names, "parameters": anchors.parameters, "labels": anchors.labels]
    let json = try JSONSerialization.data(withJSONObject: row, options: encoder)
    print(String(decoding: json, as: UTF8.self))
}
