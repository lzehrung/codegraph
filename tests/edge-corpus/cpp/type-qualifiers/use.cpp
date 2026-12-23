#include "api.hpp"

constexpr int Capacity = 4; // @def capacity=Capacity
int selected[Capacity]; // @goto capacity=Capacity @ref capacity @coverage capacity complete @rename capacity safe
studio::Widget* current = nullptr; // @goto studioNamespace=studio @goto widgetClass=Widget @ref widgetClass @not-ref decoyFunction @rename widgetClass unsafe
studio::Count total = 0; // @goto countAlias=Count @ref countAlias
int static_use() { return studio::Widget::make(); } // @goto widgetClass=Widget @goto staticMake=make @ref widgetClass @ref staticMake @not-ref decoyMake
void construct() {
    (void)studio::Widget(1); // @goto not_found=Widget @not-ref decoyFunction @not-ref widgetClass
    auto allocated = new studio::Widget(2); // @goto not_found=Widget @not-ref decoyFunction @not-ref widgetClass
    delete allocated;
}
int independent() { return decoy::Widget(7); } // @goto decoyFunction=Widget @ref decoyFunction @not-ref widgetClass

int inspect(const studio::Widget& value) { return 0; } // @goto widgetClass=Widget @ref widgetClass @not-ref decoyFunction
void configure(
    const studio::Widget& fallback = // @goto widgetClass=Widget @ref widgetClass @not-ref decoyFunction
        studio::Widget(3)); // @goto widgetConstructor=Widget @known-gap missing_default_widget_constructor observed=not_found @not-ref decoyFunction
auto braced() {
    return studio::Widget{3}; // @goto widgetConstructor=Widget @known-gap missing_braced_widget_constructor observed=not_found @not-ref decoyFunction
}
using StudioMode =
    studio::Widget::Mode; // @goto nestedWidgetMode=Mode @known-gap missing_nested_widget_enum observed=not_found @not-ref decoyMode
struct ExplicitChild : studio::Widget {
    ExplicitChild() : studio::Widget(1) {} // @goto widgetConstructor=Widget @known-gap missing_qualified_base_constructor observed=not_found @not-ref widgetClass @not-ref decoyFunction
};
struct ImplicitChild : aggregate::Widget {
    ImplicitChild() : aggregate::Widget() {} // @goto aggregateWidget=Widget @ref aggregateWidget @not-ref decoyFunction
};
