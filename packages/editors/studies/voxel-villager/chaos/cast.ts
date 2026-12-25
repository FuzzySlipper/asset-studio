// The role order is shared by the bake, the contact sheets and the street.
export const roles = ['Infantryman', 'Merchant', 'News seller', 'Cavalry officer', 'Labourer'];
export const directions = ['Romantic adventure', 'Painted social caricature', 'Continental adventure'];
export const names = ['Bastien', 'Osric', 'Marta', 'Sabine', 'Jory'];
export const indexOf = (direction: number, role: number) => direction * roles.length + role;
