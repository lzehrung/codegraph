function hit(): void {} // @def function=hit

function owner(): void {
  const callback: (action: () => void) => void = hit => {
    hit();
  };
  callback(() => {});
  hit();
}

async function asyncOwner(): Promise<void> {
  const callback: (action: () => void) => Promise<void> = async hit => { // @def asyncParameter=hit
    hit(); // @goto asyncParameter @not-ref function
  };
  await callback(() => {});
  hit();
}
