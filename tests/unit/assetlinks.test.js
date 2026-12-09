const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../server/main.js'), 'utf8');
const start = source.indexOf("  app.get('/.well-known/assetlinks.json'");
const end = source.indexOf("  app.get('/.well-known/apple-developer", start);
const route = source.slice(start, end);

it.each([undefined, 'false', '1'])('keeps the paid association disabled unless explicitly enabled (%s)', (enabled) => {
  expect(request(enabled)).toEqual([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.foxdebug.acodefree',
        sha256_cert_fingerprints: ['12:66:9B:CA:68:91:87:C3:2A:49:ED:9B:5B:06:3A:06:0E:5B:67:75:34:50:4F:46:DC:DA:A0:AF:71:90:CB:93'],
      },
    },
  ]);
});

it('adds the paid Play signing certificate only after rollout opt-in', () => {
  const links = request('true');
  expect(links).toHaveLength(2);
  expect(links[0]).toEqual(request()[0]);
  expect(links[1]).toEqual({
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'com.foxdebug.acode',
      sha256_cert_fingerprints: ['54:9A:96:D1:21:72:ED:D5:46:58:BF:4D:32:51:10:5F:5E:A6:6F:31:B0:4A:01:20:12:B3:5C:8A:85:AE:B5:65'],
    },
  });
});

function request(enabled) {
  let body;
  vm.runInNewContext(route, {
    process: { env: { ACODE_PAID_APP_LINKS_ENABLED: enabled } },
    app: {
      get(routePath, handler) {
        expect(routePath).toBe('/.well-known/assetlinks.json');
        handler(
          {},
          {
            send: (value) => {
              body = JSON.parse(JSON.stringify(value));
            },
          },
        );
      },
    },
  });
  return body;
}
