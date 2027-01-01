// Read written-file records directly; the compiler, not a workspace index, identifies symbols.
#include <indexstore/indexstore.h>
#include <cstdio>
#include <cstdlib>
#include <set>
#include <string>
#include <string_view>
#include <utility>

static std::string str(indexstore_string_ref_t text) {
  return {text.data, text.length};
}
static void print(indexstore_string_ref_t text) {
  if (text.length) std::fwrite(text.data, 1, text.length, stdout);
}
static void symbol(indexstore_symbol_t sym) {
  std::printf("\t%u\t", static_cast<unsigned>(indexstore_symbol_get_kind(sym)));
  print(indexstore_symbol_get_usr(sym));
  std::putchar('\t');
  print(indexstore_symbol_get_name(sym));
}
static void require(bool ok, indexstore_error_t error) {
  if (ok) return;
  std::fprintf(stderr, "Index store: %s\n", error ? indexstore_error_get_description(error) : "iteration failed");
  std::exit(1);
}
struct Reader {
  indexstore_t store;
  std::string_view root;
  std::set<std::pair<std::string, std::string>> seen;
};

int main(int argc, char **argv) {
  if (argc != 3) return 2;
  indexstore_error_t error = nullptr;
  auto store = indexstore_store_create(argv[1], &error);
  require(store != nullptr, error);
  Reader reader{store, argv[2], {}};
  require(indexstore_store_units_apply_f(store, 1, &reader, [](void *ctx, indexstore_string_ref_t name) {
    auto &reader = *static_cast<Reader *>(ctx);
    indexstore_error_t error = nullptr;
    auto unit = indexstore_unit_reader_create(reader.store, str(name).c_str(), &error);
    require(unit != nullptr, error);
    const bool read = indexstore_unit_reader_dependencies_apply_f(unit, ctx, [](void *ctx, indexstore_unit_dependency_t dep) {
      if (indexstore_unit_dependency_get_kind(dep) != INDEXSTORE_UNIT_DEPENDENCY_RECORD) return true;
      auto &reader = *static_cast<Reader *>(ctx);
      auto file = str(indexstore_unit_dependency_get_filepath(dep));
      if (!file.starts_with(reader.root) || !file.ends_with(".swift")) return true;
      auto name = str(indexstore_unit_dependency_get_name(dep));
      if (!reader.seen.emplace(file, name).second) return true;
      indexstore_error_t error = nullptr;
      auto record = indexstore_record_reader_create(reader.store, name.c_str(), &error);
      require(record != nullptr, error);
      std::printf("F\t%s\n", file.c_str() + reader.root.size());
      const bool read = indexstore_record_reader_occurrences_apply_f(record, nullptr, [](void *, indexstore_occurrence_t occurrence) {
        unsigned line, column;
        indexstore_occurrence_get_line_col(occurrence, &line, &column);
        std::printf("O\t%u\t%u\t%llu", line, column,
                    static_cast<unsigned long long>(indexstore_occurrence_get_roles(occurrence)));
        symbol(indexstore_occurrence_get_symbol(occurrence));
        const bool relations = indexstore_occurrence_relations_apply_f(occurrence, nullptr, [](void *, indexstore_symbol_relation_t relation) {
          std::printf("\t%llu", static_cast<unsigned long long>(indexstore_symbol_relation_get_roles(relation)));
          symbol(indexstore_symbol_relation_get_symbol(relation));
          return true;
        });
        std::putchar('\n');
        return relations;
      });
      indexstore_record_reader_dispose(record);
      return read;
    });
    indexstore_unit_reader_dispose(unit);
    return read;
  }), nullptr);
  indexstore_store_dispose(store);
}
