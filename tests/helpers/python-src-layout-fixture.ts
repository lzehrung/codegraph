export const PYTHON_SRC_FLIT = `[build-system]
requires = ["flit_core>=3.11,<4"]
build-backend = "flit_core.buildapi"

[project]
name = "example-distribution"
version = "1.0.0"

[tool.flit.module]
name = "widget"
`;

export const PYTHON_SRC_LAYOUT_FILES = {
  "pyproject.toml": PYTHON_SRC_FLIT,
  "src/widget/__init__.py": "from .core import invoke as invoke\n",
  "src/widget/core.py": "def invoke():\n    return 1\n",
  "tests/use.py": [
    "import widget",
    "from widget.core import invoke as direct",
    "def exercise():",
    "    return widget.invoke() + direct()",
    "",
  ].join("\n"),
  "examples/tutorial/pyproject.toml": '[project]\nname = "tutorial"\ndependencies = ["widget"]\n',
  "examples/tutorial/run.py": "from widget import invoke\ndef run():\n    return invoke()\n",
  "elsewhere.py": "def invoke():\n    return 2\n",
};

export const PYTHON_SRC_DECLARATION = { file: "src/widget/core.py", line: 1, token: "invoke" };
export const PYTHON_SRC_USE = { file: "tests/use.py", line: 4, token: "invoke" };
export const PYTHON_SRC_DIRECT = { file: "tests/use.py", line: 4, token: "direct" };
export const PYTHON_SRC_NESTED = { file: "examples/tutorial/run.py", line: 3, token: "invoke" };

export const PYTHON_SRC_INSIDE_FILES = {
  "src/widget/inside.py":
    "import widget\nfrom widget import invoke as direct\n\ndef inside():\n    return widget.invoke() + direct()\n",
  "src/widget/widget.py": "def invoke():\n    return 9\n",
};
export const PYTHON_SRC_INSIDE_USES = ["invoke", "direct"].map((token) => ({
  file: "src/widget/inside.py",
  line: 5,
  token,
}));

export const PYTHON_SRC_CHILD = "src/widget/feature/__init__.py";
export const PYTHON_SRC_CHILD_FILES = {
  ...PYTHON_SRC_LAYOUT_FILES,
  [PYTHON_SRC_CHILD]: "def invoke():\n    return 3\n",
  "src/widget/feature.py": "def invoke():\n    return 4\n",
  "tests/feature.py": [
    "from widget.feature import invoke",
    "from widget import feature",
    "def direct():",
    "    return invoke()",
    "def through_package():",
    "    return feature.invoke()",
    "",
  ].join("\n"),
};
export const PYTHON_SRC_CHILD_USES = [4, 6].map((line) => ({ file: "tests/feature.py", line, token: "invoke" }));
export const PYTHON_SRC_CHILD_BOUNDARY = { "src/widget/feature/pyproject.toml": '[project]\nname = "independent"\n' };
