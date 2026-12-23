#include "./namespaces.hpp"

int build_widget_value() {
  aliases::Widget widget{};
  return toolkit::buildWidget();
}

namespace sizing::model::client {
int length(const Node& node) {
  return node.measure();
}
}
