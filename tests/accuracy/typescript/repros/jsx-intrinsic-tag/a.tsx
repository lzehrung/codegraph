// `<button>` opens the local `button`; renaming it renames the tag.
export function run() {
  const view = <button></button>;
  const button = view;
  return button;
}
