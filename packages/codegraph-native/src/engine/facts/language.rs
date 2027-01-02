//! The languages that the engine reads, and which of them belong together.

use super::Builder;
use crate::engine::rules::Rules;

/// The languages this engine owns. Each has one grammar and one lowering.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Language {
    Go,
    JavaScript,
    TypeScript,
    Tsx,
    Python,
    CSharp,
    Rust,
    Java,
    Kotlin,
    C,
    Cpp,
    /// A `.h` that nobody has mapped to one of the two. Its text says which it is ([`Language::of_text`]).
    CHeader,
    Ruby,
    Terraform,
    /// `.tfvars` and `terragrunt.hcl`, which give the variables of a module their values.
    TerraformValues,
    Sql,
    Zig,
    Scss,
    Css,
    LessCss,
    Swift,
    Php,
}

/// Languages whose files can refer to each other. Shared code only compares families with each other. How one differs
/// from the rest is a question for its [`Rules`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Family {
    Go,
    Ecma,
    Python,
    CSharp,
    Rust,
    Jvm,
    Cpp,
    Ruby,
    Terraform,
    Sql,
    Zig,
    Scss,
    Swift,
    Php,
}

/// The ends of files without code. Any other file can pass on what the project declares, also one with an end that only
/// a config of the project knows.
pub(crate) const DATA: [&str; 40] = [
    ".avif", ".bmp", ".css", ".csv", ".eot", ".flac", ".gif", ".glsl", ".gql", ".graphql", ".ico", ".jpeg", ".jpg",
    ".json", ".json5", ".jsonc", ".less", ".md", ".mp3", ".mp4", ".node", ".ogg", ".otf", ".pcss", ".pdf", ".png",
    ".postcss", ".sass", ".scss", ".sql", ".styl", ".svg", ".toml", ".ttf", ".txt", ".wasm", ".webp", ".woff",
    ".woff2", ".yaml",
];

/// The grammar that also reads JSON with comments, by its id.
pub(crate) const JSON_GRAMMAR: &str = "js";

/// Grammar lookup for lowering source and embedded text, not the public parser API.
pub(crate) fn grammar_for_id(id: &str) -> Option<tree_sitter::Language> {
    match id {
        "postgres" => Some(tree_sitter_postgres::LANGUAGE.into()),
        "plpgsql" => Some(tree_sitter_postgres::LANGUAGE_PLPGSQL.into()),
        "sass-module" => Some(tree_sitter_scss::LANGUAGE.into()),
        _ => crate::languages::language_for_id(id),
    }
}

#[cfg(test)]
mod tests {
    use super::grammar_for_id;

    #[test]
    fn both_scss_grammars_keep_their_own_parser_and_scanner() {
        let source = "$x: 1 !default;";
        let parse = |id| {
            let grammar = grammar_for_id(id).unwrap();
            crate::parser_pool::parse_source(source, id, &grammar).unwrap()
        };
        assert!(crate::languages::language_for_id("sass-module").is_none());
        for id in ["scss", "sass-module", "scss"] {
            let tree = parse(id);
            let root = tree.root_node();
            let declaration = root.named_child(0).unwrap();
            if id == "scss" {
                assert_eq!(declaration.kind(), "declaration");
                assert_eq!(declaration.named_child(0).unwrap().kind(), "property_name");
            } else {
                assert!(!root.has_error(), "{}", root.to_sexp());
                assert_eq!(declaration.kind(), "variable_declaration");
                assert_eq!(declaration.named_child(0).unwrap().kind(), "variable_name");
            }
        }
    }

    #[test]
    fn postgres_grammars_are_private_and_read_statements_and_functions() {
        for (id, source, expected) in [
            ("postgres", "SELECT id FROM books WHERE id = 1;", "SelectStmt"),
            ("postgres", "CREATE FUNCTION total() RETURNS integer AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;", "CreateFunctionStmt"),
            ("plpgsql", "BEGIN PERFORM 1; END;", "stmt_perform"),
            ("plpgsql", "DECLARE total integer := 1; BEGIN RETURN total; END;", "stmt_return"),
        ] {
            assert!(crate::languages::language_for_id(id).is_none());
            let grammar = grammar_for_id(id).unwrap();
            let tree = crate::parser_pool::parse_source(source, id, &grammar).unwrap();
            let root = tree.root_node();
            let parsed = root.to_sexp();
            assert!(!root.has_error() && parsed.contains(&format!("({expected}")), "{id}: {parsed}");
        }
    }
}

pub(crate) const LANGUAGES: [Language; 22] = [
    Language::Go,
    Language::JavaScript,
    Language::TypeScript,
    Language::Tsx,
    Language::Python,
    Language::CSharp,
    Language::Rust,
    Language::Java,
    Language::Kotlin,
    Language::C,
    Language::Cpp,
    Language::CHeader,
    Language::Ruby,
    Language::Terraform,
    Language::TerraformValues,
    Language::Sql,
    Language::Zig,
    Language::Scss,
    Language::Css,
    Language::LessCss,
    Language::Swift,
    Language::Php,
];

impl Language {
    pub(crate) fn from_id(id: &str) -> Option<Self> {
        LANGUAGES.into_iter().find(|each| each.id() == id)
    }

    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Go => "go",
            Self::JavaScript => "js",
            Self::TypeScript => "ts",
            Self::Tsx => "tsx",
            Self::Python => "python",
            Self::CSharp => "csharp",
            Self::Rust => "rust",
            Self::Java => "java",
            Self::Kotlin => "kotlin",
            Self::C => "c",
            Self::Cpp => "cpp",
            Self::CHeader => "c-header",
            Self::Ruby => "ruby",
            Self::Terraform => "terraform",
            Self::TerraformValues => "terraform-values",
            Self::Sql => "sql",
            Self::Zig => "zig",
            Self::Scss => "scss",
            Self::Css => "css",
            Self::LessCss => "less",
            Self::Swift => "swift",
            Self::Php => "php",
        }
    }

    /// The grammar that reads it here. Another one still reads SQL for everything outside of the engine.
    pub(crate) fn grammar(self) -> Option<(&'static str, tree_sitter::Language)> {
        let id = match self {
            Self::Sql => "postgres",
            Self::Scss => "sass-module",
            _ => self.id(),
        };
        Some((id, grammar_for_id(id)?))
    }

    pub(crate) fn family(self) -> Family {
        match self {
            Self::Go => Family::Go,
            Self::JavaScript | Self::TypeScript | Self::Tsx => Family::Ecma,
            Self::Python => Family::Python,
            Self::CSharp => Family::CSharp,
            Self::Rust => Family::Rust,
            Self::Java | Self::Kotlin => Family::Jvm,
            Self::C | Self::Cpp | Self::CHeader => Family::Cpp,
            Self::Ruby => Family::Ruby,
            Self::Terraform | Self::TerraformValues => Family::Terraform,
            Self::Sql => Family::Sql,
            Self::Zig => Family::Zig,
            Self::Scss | Self::Css | Self::LessCss => Family::Scss,
            Self::Swift => Family::Swift,
            Self::Php => Family::Php,
        }
    }

    /// The language whose grammar reads a text, where the name of the file leaves that open.
    pub(crate) fn of_text(self, source: &str) -> Self {
        match self {
            Self::CHeader => super::cpp::of_header(source),
            _ => self,
        }
    }

    /// Reads a text that can hold secrets, so nobody may keep more of it than this takes. Nothing for any other text.
    pub(super) fn secretive(self) -> Option<fn(&str, &mut Builder)> {
        matches!(self, Self::TerraformValues).then_some(super::terraform::values::lower)
    }

    pub(crate) fn rules(self) -> &'static Rules {
        match self {
            Self::Kotlin => &crate::engine::rules::jvm::KOTLIN,
            _ => self.family().rules(),
        }
    }
}
