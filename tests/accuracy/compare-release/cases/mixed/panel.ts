import styles from "./panel.module.scss";

export function renderCard(): string {
  return styles.card;
}

export function render(): string {
  return renderCard();
}

export function unrelated(): string {
  const local = { card: "not a CSS class" };
  return local.card;
}
