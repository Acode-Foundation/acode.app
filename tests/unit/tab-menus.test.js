import fs from 'node:fs';
import * as menus from '../../client/components/sideTabs/menus';

const icons = fs.readFileSync('client/res/icons/style.css', 'utf8');
const tabs = Object.values(menus)
  .filter((menu) => typeof menu === 'object')
  .flatMap((menu) => Object.values(menu))
  .filter((tab) => tab?.icon);

it('has an icon in the font for every tab, and a different one for each tab of the admin panel', () => {
  expect(tabs.length).toBeGreaterThan(20);
  for (const { id, icon } of tabs) expect({ id, exists: icons.includes(`.icon.${icon}:`) }).toEqual({ id, exists: true });
  const used = Object.values(menus.ADMIN_TABS).map(({ icon }) => icon);
  expect(used.filter((icon, index) => used.indexOf(icon) !== index)).toEqual([]);
});

it('has only tabs that exist as shortcuts', () => {
  for (const [id] of menus.ADMIN_SHORTCUTS) expect(menus.ADMIN_TABS).toHaveProperty(id);
});
