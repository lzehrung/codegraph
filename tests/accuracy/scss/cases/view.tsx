import styles from './card.module.css';
export const card = () => <div className={styles.card} />; // @use card
export const button = styles['button']; // @use button
export const outside = styles.external; // @outside external
export const shadow = (styles: { card: string }) => styles.card;
