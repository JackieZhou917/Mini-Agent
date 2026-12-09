function subtract(a: number, b: number, c?: number) {
  if (c !== undefined) {
    return a - b - c;
  }
  return a - b;
}

function add(a: number, b: number) {
  return a + b;
}