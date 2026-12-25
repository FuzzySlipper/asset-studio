// The role order is shared by the bake, the contact sheets and the street.
export const roles = ['Infantryman', 'Merchant', 'News seller', 'Cavalry officer', 'Labourer'];
export const directions = ['Original romantic', 'Social caricature', 'Continental', 'Revised romantic'];
export const revised = 3;
export const names = ['Bastien', 'Osric', 'Marta', 'Sabine', 'Jory'];
export const indexOf = (direction: number, role: number) => direction * roles.length + role;
