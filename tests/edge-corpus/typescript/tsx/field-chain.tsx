class Controller {
    open() {} // @def open
}

type PanelProps = { controller: Controller }; // @def controller

function FieldChain(props: PanelProps) {
    props.controller.open(); // @ref controller @ref open
    props.controller.open(); // @goto open
}
