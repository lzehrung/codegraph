//! The names that Python itself has. A file can bind most of them again.

use std::sync::LazyLock;

use super::Name;
use crate::engine::name::HashedSet;

type Names = LazyLock<HashedSet<Name>>;

fn names(text: &str) -> HashedSet<Name> {
    text.split_whitespace().map(Name::new).collect()
}

/// The names of the module `builtins`.
pub(crate) static BUILTINS: Names = LazyLock::new(|| names(BUILTIN_TEXT));

/// What each module has without a word about it, and `__class__`, which each method has.
pub(super) static MODULE_NAMES: Names = LazyLock::new(|| GIVEN.iter().map(|name| Name::new(name)).collect());

pub(crate) fn given(_: &str) -> &'static [&'static str] {
    &GIVEN
}

/// What every value has, and every class besides, and every function.
pub(super) static OBJECT_NAMES: Names = LazyLock::new(|| {
    names(
        "__annotations__ __class__ __delattr__ __dict__ __dir__ __doc__ __eq__ __format__ __ge__ __getattribute__ __getstate__
         __gt__ __hash__ __init__ __init_subclass__ __le__ __lt__ __module__ __ne__ __new__ __reduce__ __reduce_ex__
         __repr__ __setattr__ __sizeof__ __slots__ __str__ __subclasshook__ __weakref__",
    )
});
pub(super) static CLASS_NAMES: Names = LazyLock::new(|| {
    names(
        "__abstractmethods__ __base__ __bases__ __basicsize__ __call__ __instancecheck__ __mro__ __name__ __qualname__
         __subclasscheck__ __subclasses__ __type_params__ mro",
    )
});
pub(super) static FUNCTION_NAMES: Names = LazyLock::new(|| {
    names(
        "__annotations__ __call__ __class__ __closure__ __code__ __defaults__ __dict__ __doc__ __func__ __get__ __globals__
         __kwdefaults__ __module__ __name__ __qualname__ __self__ __wrapped__",
    )
});

/// Generic types from outside that hold what stands between their brackets.
pub(super) static SEQUENCES: Names = LazyLock::new(|| {
    names(
        "AbstractSet AsyncGenerator AsyncIterable AsyncIterator Collection Deque FrozenSet Generator Iterable Iterator
         KeysView List MutableSequence MutableSet Reversible Sequence Set Tuple ValuesView WeakSet array deque frozenset
         list set tuple",
    )
});
pub(super) static MAPS: Names = LazyLock::new(|| {
    names(
        "ChainMap DefaultDict Dict Mapping MutableMapping OrderedDict WeakKeyDictionary WeakValueDictionary defaultdict
         dict",
    )
});

/// They say something about a type that decides nothing about its members.
pub(super) static AROUND: Names =
    LazyLock::new(|| names("Annotated ClassVar Final InitVar NotRequired Optional ReadOnly Required"));

/// Methods of lists and maps that give a part of them.
pub(super) static OF_PARTS: Names = LazyLock::new(|| names("copy get items pop popleft setdefault values"));

/// Other classes from outside whose values keep what code gives them.
pub(super) static HOLDING: Names =
    LazyLock::new(|| names("ContextVar LifoQueue Namespace PriorityQueue Queue SimpleNamespace SimpleQueue local"));

/// Functions and classes that make a type. What code writes with it can have members of the project.
pub(super) static MAKING: Names =
    LazyLock::new(|| names("NamedTuple NewType ParamSpec TypeVar TypeVarTuple namedtuple"));

/// Functions and classes of the language that never give a value of the project.
pub(super) static CLOSED: Names = LazyLock::new(|| {
    names(
        "abs bool bytearray bytes callable chr complex float format hasattr hash hex id input int isinstance issubclass
         len open ord range repr round str",
    )
});

/// Functions and modules of Python that give whatever code has made: a name that it works out, or a stored value.
pub(super) static GIVING: Names = LazyLock::new(|| names("__import__ eval gc importlib inspect pickle pkgutil shelve"));

/// The modules that come with Python, in any version since 3.8. The TypeScript side has the same list
/// (`src/util/resolution/python-source-layout.ts`).
pub(super) static STANDARD_MODULES: Names = LazyLock::new(|| names(STANDARD_TEXT));

const GIVEN: [&str; 13] = [
    "__annotations__",
    "__builtins__",
    "__cached__",
    "__class__",
    "__debug__",
    "__dict__",
    "__doc__",
    "__file__",
    "__loader__",
    "__name__",
    "__package__",
    "__path__",
    "__spec__",
];

const BUILTIN_TEXT: &str = "\
    ArithmeticError AssertionError AttributeError BaseException BaseExceptionGroup BlockingIOError \
    BrokenPipeError BufferError BytesWarning ChildProcessError ConnectionAbortedError ConnectionError \
    ConnectionRefusedError ConnectionResetError DeprecationWarning EOFError Ellipsis EncodingWarning \
    EnvironmentError Exception ExceptionGroup False FileExistsError FileNotFoundError FloatingPointError \
    FutureWarning GeneratorExit IOError ImportError ImportWarning IndentationError IndexError InterruptedError \
    IsADirectoryError KeyError KeyboardInterrupt LookupError MemoryError ModuleNotFoundError NameError None \
    NotADirectoryError NotImplemented NotImplementedError OSError OverflowError PendingDeprecationWarning \
    PermissionError ProcessLookupError PythonFinalizationError RecursionError ReferenceError ResourceWarning \
    RuntimeError RuntimeWarning StopAsyncIteration StopIteration SyntaxError SyntaxWarning SystemError \
    SystemExit TabError TimeoutError True TypeError UnboundLocalError UnicodeDecodeError UnicodeEncodeError \
    UnicodeError UnicodeTranslateError UnicodeWarning UserWarning ValueError Warning WindowsError \
    ZeroDivisionError _IncompleteInputError __build_class__ __debug__ __import__ abs aiter all anext any ascii \
    bin bool breakpoint bytearray bytes callable chr classmethod compile complex copyright credits delattr dict \
    dir divmod enumerate eval exec exit filter float format frozenset getattr globals hasattr hash help hex id \
    input int isinstance issubclass iter len license list locals map max memoryview min next object oct open ord \
    pow print property quit range repr reveal_locals reveal_type reversed round set setattr slice sorted \
    staticmethod str sum super tuple type vars zip";

const STANDARD_TEXT: &str = "\
    __future__ _abc _aix_support _android_support _apple_support _ast _asyncio _bisect _blake2 _bz2 _codecs \
    _codecs_cn _codecs_hk _codecs_iso2022 _codecs_jp _codecs_kr _codecs_tw _collections _collections_abc \
    _colorize _compat_pickle _compression _contextvars _csv _ctypes _curses _curses_panel _datetime _dbm \
    _decimal _elementtree _frozen_importlib _frozen_importlib_external _functools _gdbm _hashlib _heapq _imp \
    _interpchannels _interpqueues _interpreters _io _ios_support _json _locale _lsprof _lzma _markupbase _md5 \
    _multibytecodec _multiprocessing _opcode _opcode_metadata _operator _osx_support _overlapped _pickle \
    _posixshmem _posixsubprocess _py_abc _pydatetime _pydecimal _pyio _pylong _pyrepl _queue _random _scproxy \
    _sha1 _sha2 _sha3 _signal _sitebuiltins _socket _sqlite3 _sre _ssl _stat _statistics _string _strptime \
    _struct _suggestions _symtable _sysconfig _thread _threading_local _tkinter _tokenize _tracemalloc _typing \
    _uuid _warnings _weakref _weakrefset _winapi _wmi _zoneinfo abc aifc annotationlib antigravity argparse \
    array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii bisect builtins bz2 cProfile calendar \
    cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall compression concurrent \
    configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal \
    difflib dis distutils doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput \
    fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib \
    heapq hmac html http idlelib imaplib imp importlib inspect io ipaddress itertools json keyword lib2to3 \
    linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt \
    multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev \
    pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats \
    pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource \
    rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtpd smtplib sndhdr socket \
    socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct \
    subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap this \
    threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle turtledemo types \
    typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref \
    xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo";
