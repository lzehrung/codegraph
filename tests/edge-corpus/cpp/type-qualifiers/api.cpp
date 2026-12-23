#include "api.hpp"
namespace studio {
Widget::Widget(int) {}
Widget::
~Widget() {} // @def destructorDefinition=Widget @goto destructorDefinition=Widget @not-ref widgetClass
int Widget::make() { return 4; } // @goto widgetClass=Widget @ref widgetClass
}
