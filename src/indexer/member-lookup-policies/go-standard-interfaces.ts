/**
 * Exported method names of the Go standard library's interfaces, from the `api/` lists of Go 1.27, plus the methods
 * that the `errors` package looks for (`As`, `Is`, `Unwrap`). A type can satisfy such an interface without naming it,
 * and the interface is not in the index. Interfaces with unexported methods are left out: no other package can satisfy
 * them. `Error` is not listed, because only its form without parameters satisfies `error`.
 */
const NAMES = `
Accept Add Addr Align Alignof AppendBinary AppendText AppendUint16 AppendUint32 AppendUint64
ArtifactDir As AssignableTo At Attr Begin BeginTx Bits BlockSize Bounds Bytes CanSeq CanSeq2 ChanDir
Chdir CheckNamedValue Cleanup Clone Close CloseNotify ColorIndexAt ColorModel ColumnConverter
ColumnTypeDatabaseTypeName ColumnTypeLength ColumnTypeNullable ColumnTypePrecisionScale
ColumnTypeScanType Columns Commit Common Comparable Connect Context Control Convert ConvertValue
ConvertibleTo Cookies Copy CryptBlocks Curve Deadline Decapsulate Decrypt DeriveKeyPair Done Double
Draw Driver ECDH Elem Enabled Encapsulate Encapsulator Encrypt End Equal Err Errorf Eval ExactString
Exec ExecContext Exported Fail FailNow Failed Fatal Fatalf Field FieldAlign FieldByIndex FieldByName
FieldByNameFunc Fields Flag Flush Format Generate GenerateKey Get Glob Gname GoString GobDecode
GobEncode Handle HasNextResultSet Hash HashFunc Header Helper Hijack ID Id Implements Import
ImportFrom In Info Ins Int63 Is IsDir IsOnCurve IsValid IsVariadic KEM Key Kind LastInsertId Len
Less Level LocalAddr Lock Log LogValue Logf Lstat MarshalBinary MarshalJSON MarshalJSONTo
MarshalText MarshalXML MarshalXMLAttr Method MethodByName Methods ModTime Mode Name Network
NewPrivateKey NewPublicKey Next NextResultSet NextRow NonceSize NumField NumIn NumInput NumMethod
NumOut Offsetsof Open OpenConnector Out Output Outs OverflowComplex OverflowFloat OverflowInt
OverflowUint Overhead Params Parent Ping Pkg PkgPath Pop Pos Position Precision Prepare
PrepareContext Public PublicKey PublicSuffix Push Put PutUint16 PutUint32 PutUint64 Quantize Query
QueryContext RGBA RGBA64At Raw Read ReadAt ReadByte ReadDir ReadFile ReadFrom ReadLink
ReadRequestBody ReadRequestHeader ReadResponseBody ReadResponseHeader ReadRune Readdir RemoteAddr
Reset ResetSession Rollback RoundTrip RowsAffected RuntimeError ScalarBaseMult ScalarMult Scan
ScanColumn Seal Seed Seek ServeHTTP Set SetCookies SetDeadline SetRGBA64 SetReadDeadline
SetWriteDeadline Setenv Sign SignMessage Signal Size Sizeof Skip SkipNow SkipSpace Skipf Skipped
Start Stat String Sub Sum Sum32 Sum64 Swap Sys SyscallConn TempDir Temporary Timeout Token Type
Uint16 Uint32 Uint64 Uname Underlying Unlock UnmarshalBinary UnmarshalJSON UnmarshalJSONFrom
UnmarshalText UnmarshalXML UnmarshalXMLAttr UnreadByte UnreadRune Unwrap Value Visit Width WithAttrs
WithGroup Write WriteAt WriteByte WriteHeader WriteRequest WriteResponse WriteString WriteTo
XORKeyStream
`;

export const GO_STANDARD_INTERFACE_METHODS: ReadonlySet<string> = new Set(NAMES.trim().split(/\s+/));
