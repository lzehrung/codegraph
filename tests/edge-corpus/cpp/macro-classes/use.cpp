#include "api.hpp"
#include "decoy.hpp"

int from_macro() {
    demo::Widget item; // @goto macroNamespace=demo @goto exportedWidget=Widget @ref exportedWidget @not-ref otherWidget
    return item.run(); // @goto exportedRun=run @ref exportedRun @not-ref otherRun
}
int from_plain() {
    demo::Plain item; // @goto plainType=Plain @ref plainType
    return item.run(); // @goto plainRun=run @ref plainRun @not-ref exportedRun
}
int from_other() {
    other::Widget item; // @goto otherWidget=Widget @not-ref exportedWidget
    return item.run(); // @goto otherRun=run @ref otherRun @not-ref exportedRun
}
int from_packet() {
    demo::Packet packet{3}; // @goto packetType=Packet @ref packetType
    return packet.value; // @goto packetValue=value @ref packetValue
}
int from_template() {
    demo::Shelf<int> shelf; // @goto shelfType=Shelf @ref shelfType
    return shelf.stored(1); // @goto shelfStored=stored @ref shelfStored
}
int from_nested() { return demo::Widget::Nested::load(); } // @goto exportedWidget=Widget @goto exportedLoad=load @ref exportedWidget @ref exportedLoad
int from_template_static() { return demo::Shelf<int>::stored(); } // @goto shelfType=Shelf @goto shelfStatic=stored @ref shelfStatic @not-ref otherStored
int from_trailing(trailing::TrailingWidget& item) {
    return item.run(1); // @goto trailingRun=run @known-gap missing_trailing_member_macro_call observed=not_found @not-ref otherTrailingRun
}
