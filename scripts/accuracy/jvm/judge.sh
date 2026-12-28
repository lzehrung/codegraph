#!/bin/sh
set -eu
export LC_ALL=C.UTF-8
compiler=$(cat request/compiler)
analysis=$(cat request/analysis)
runtime=$(cat request/runtime)
mode=$(cat request/mode)
exports='--add-exports=jdk.compiler/com.sun.tools.javac.api=ALL-UNNAMED --add-exports=jdk.compiler/com.sun.tools.javac.code=ALL-UNNAMED --add-exports=jdk.compiler/com.sun.tools.javac.parser=ALL-UNNAMED --add-exports=jdk.compiler/com.sun.tools.javac.tree=ALL-UNNAMED --add-exports=jdk.compiler/com.sun.tools.javac.util=ALL-UNNAMED'
# All paths are inside the container. Annotation processors and project build scripts are never loaded.
mkdir /work/judge
javac $exports -d /work/judge JavaBindings.java
kotlinc() {
    java -Xmx1200m -XX:ActiveProcessorCount=3 -cp "$compiler" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler \
        -no-stdlib -no-reflect -jvm-target 21 "$@"
}
if [ -n "$analysis" ]; then
    kotlinc -classpath "$analysis" -d /work/judge KotlinBindings.kt >&2
    if [ "$mode" = kinds ]; then
        java -cp "/work/judge:$analysis" KotlinBindingsKt --kinds
        exit
    fi
    # Recycle the standalone session process regularly. Compiler caches need not survive a batch.
    grep -l '\.kt$' request/p*/files | sed 's,/files$,,' > /work/kotlin-projects || :
    if [ -s /work/kotlin-projects ]; then
        split -l 8 /work/kotlin-projects /work/kotlin-part-
        for part in /work/kotlin-part-*; do
            java -Xmx2g -XX:ActiveProcessorCount=3 -cp "/work/judge:$analysis" KotlinBindingsKt "$part" "$runtime"
        done
    fi
fi
for project in request/p*; do
    [ -f "$project/files" ] || continue
    mkdir "$project/classes"
    if grep -q '\.kt$' "$project/files" && { [ "$mode" = run ] || grep -q '\.java$' "$project/files"; }; then
        sed "s,^,\"$project/src/,;s,$,\"," "$project/files" > "$project/args"
        if ! kotlinc -classpath "$runtime" -d "$project/classes" "@$project/args" 2>"$project/kotlinc.log"; then
            if [ "$mode" = run ]; then
                printf 'R\t%s\tfailed\n' "${project##*/}"
                continue
            fi
        fi
    fi
    if [ "$mode" = collect ]; then
        printf 'J\t%s\n' "${project##*/}"
        java -Xmx800m -XX:ActiveProcessorCount=3 $exports -cp /work/judge JavaBindings \
            "$project/src" "$project/classes" "$runtime" "$project/bridge" "$project/files" collect
    else
        if java -Xmx800m -XX:ActiveProcessorCount=3 $exports -cp /work/judge JavaBindings \
            "$project/src" "$project/classes" "$runtime" "$project/bridge" "$project/files" run &&
            timeout 5 java -Xmx128m -cp "$project/classes:$runtime" "$(cat "$project/entry")" > "$project/stdout"; then
            printf 'R\t%s\tok\t%s\n' "${project##*/}" "$(base64 -w0 < "$project/stdout")"
        else
            printf 'R\t%s\tfailed\n' "${project##*/}"
        fi
    fi
    rm -rf "$project/classes"
done
