import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDefaultDnsBackend,
  DnsService,
  FakeDnsBackend,
  LinuxDnsBackend,
  MacDnsBackend,
  parseMacDnsServers,
  parseMacNetworkServices,
  parseNmcliConnections,
  parseNmcliDetails,
  parseResolvectlStatus,
  WindowsDnsBackend,
} from './dns.ts';

test('createDefaultDnsBackend picks the right backend for each platform', () => {
  assert.ok(createDefaultDnsBackend('win32') instanceof WindowsDnsBackend);
  assert.ok(createDefaultDnsBackend('darwin') instanceof MacDnsBackend);
  assert.ok(createDefaultDnsBackend('linux') instanceof LinuxDnsBackend);

  const other = createDefaultDnsBackend('freebsd');
  assert.equal(other.supported, false);
});

test('parseMacNetworkServices trims lines, strips header, and ignores disabled or unsafe entries', () => {
  const sample = [
    'An asterisk (*) denotes that a network service is disabled.',
    '  Wi-Fi  ',
    '*Thunderbolt Bridge',
    'USB 10/100/1000 LAN',
    'Wi-Fi; rm -rf /',
    '',
    '  iPhone USB',
  ].join('\n');

  assert.deepEqual(parseMacNetworkServices(sample), ['Wi-Fi', 'USB 10/100/1000 LAN', 'iPhone USB']);
});

test('parseMacDnsServers distinguishes auto vs manual and deduplicates by family', () => {
  assert.deepEqual(parseMacDnsServers("There aren't any DNS Servers set on Wi-Fi.\n"), {
    ipv4: { mode: 'auto', servers: [] },
    ipv6: { mode: 'auto', servers: [] },
  });
  assert.deepEqual(parseMacDnsServers('   '), {
    ipv4: { mode: 'auto', servers: [] },
    ipv6: { mode: 'auto', servers: [] },
  });
  assert.deepEqual(
    parseMacDnsServers('192.0.2.1\n192.0.2.2\n192.0.2.1\n2001:db8::53\nnot-an-ip\n2001:db8::53\n'),
    {
      ipv4: { mode: 'manual', servers: ['192.0.2.1', '192.0.2.2'] },
      ipv6: { mode: 'manual', servers: ['2001:db8::53'] },
    },
  );
});

test('parseNmcliConnections handles escaped colons and filters inactive, loopback, and unsafe rows', () => {
  const sample = [
    'Corp\\:VPN:tun0:vpn:activated',
    'Wired connection 1:eth0:802-3-ethernet:activated',
    'Inactive Wi-Fi:wlan0:802-11-wireless:deactivated',
    'Unbound:--:wifi:activated',
    'lo:lo:loopback:activated',
    'Bad;Name:eth1:ethernet:activated',
  ].join('\n');

  assert.deepEqual(parseNmcliConnections(sample), [
    { name: 'Corp:VPN', device: 'tun0', type: 'vpn' },
    { name: 'Wired connection 1', device: 'eth0', type: '802-3-ethernet' },
  ]);
});

test('parseNmcliDetails parses escaped IPv6 servers and ignore-auto-dns flags', () => {
  const manualOutput = [
    'ipv4.ignore-auto-dns:yes',
    'ipv4.dns:192.0.2.1,192.0.2.2',
    'ipv6.ignore-auto-dns:yes',
    'ipv6.dns:2001\\:db8\\:\\:1,2001\\:db8\\:\\:2',
  ].join('\n');

  assert.deepEqual(parseNmcliDetails(manualOutput), {
    ipv4: { mode: 'manual', servers: ['192.0.2.1', '192.0.2.2'] },
    ipv6: { mode: 'manual', servers: ['2001:db8::1', '2001:db8::2'] },
  });

  const autoOutput = [
    'ipv4.ignore-auto-dns:no',
    'ipv4.dns:',
    'IP4.DNS[1]:192.0.2.53',
    'ipv6.ignore-auto-dns:no',
    'IP6.DNS[1]:2001\\:db8\\:\\:53',
  ].join('\n');

  assert.deepEqual(parseNmcliDetails(autoOutput), {
    ipv4: { mode: 'auto', servers: ['192.0.2.53'] },
    ipv6: { mode: 'auto', servers: ['2001:db8::53'] },
  });
});

test('parseResolvectlStatus extracts link sections, strips zones/SNI, and skips loopback', () => {
  const sample = [
    'Global',
    '  DNS Servers: 198.51.100.1',
    '',
    'Link 1 (lo)',
    '  Current Scopes: none',
    '',
    'Link 2 (eth0)',
    '  Current Scopes: DNS',
    '  Current DNS Server: 192.0.2.1',
    '  DNS Servers: 192.0.2.1 192.0.2.2#dns.example',
    '               2001:db8::53%eth0',
    '  DNS Domain: local',
    '',
    'Link 3 (wlan0)',
    '  Current Scopes: none',
  ].join('\n');

  assert.deepEqual(parseResolvectlStatus(sample), [
    {
      id: 'rc:eth0',
      index: 2,
      name: 'eth0',
      ipv4: { mode: 'manual', servers: ['192.0.2.1', '192.0.2.2'] },
      ipv6: { mode: 'manual', servers: ['2001:db8::53'] },
    },
    {
      id: 'rc:wlan0',
      index: 3,
      name: 'wlan0',
      ipv4: { mode: 'auto', servers: [] },
      ipv6: { mode: 'auto', servers: [] },
    },
  ]);
});

test('MacDnsBackend rejects invalid or injected service names before invoking networksetup', async () => {
  const backend = new MacDnsBackend();
  const validSettings = {
    ipv4: { mode: 'manual' as const, servers: ['192.0.2.1'] },
    ipv6: { mode: 'auto' as const, servers: [] },
  };

  for (const badName of ['Wi-Fi; rm -rf /', 'Wi-Fi\nwhoami', 'Wi-Fi`id`', '']) {
    await assert.rejects(
      backend.change(
        { id: 'mac-test', index: 1, name: badName, ipv4: { mode: 'auto', servers: [] }, ipv6: { mode: 'auto', servers: [] } },
        validSettings,
      ),
      /Недопустимое имя/,
    );
  }
});

test('LinuxDnsBackend rejects invalid NetworkManager connection and resolvectl interface names', async () => {
  const validSettings = {
    ipv4: { mode: 'manual' as const, servers: ['192.0.2.1'] },
    ipv6: { mode: 'auto' as const, servers: [] },
  };

  const badNm = new LinuxDnsBackend();
  const nmAdapter = {
    id: 'nm:bad;rm -rf /',
    index: 1,
    name: 'bad;rm -rf /',
    interfaceDescription: 'eth0',
    ipv4: { mode: 'auto' as const, servers: [] },
    ipv6: { mode: 'auto' as const, servers: [] },
  };
  badNm.read = async () => [nmAdapter];
  await assert.rejects(badNm.change(nmAdapter, validSettings), /Недопустимое имя/);

  const badRc = new LinuxDnsBackend();
  const rcAdapter = {
    id: 'rc:eth0;whoami',
    index: 1,
    name: 'eth0;whoami',
    ipv4: { mode: 'auto' as const, servers: [] },
    ipv6: { mode: 'auto' as const, servers: [] },
  };
  badRc.read = async () => [rcAdapter];
  await assert.rejects(badRc.change(rcAdapter, validSettings), /Недопустимое имя/);
});

test('DNS cross-OS guards reject leading-dash identifiers before reading or invoking tools', async () => {
  assert.deepEqual(
    parseMacNetworkServices('Wi-Fi\n-setdnsservers\n--help\n'),
    ['Wi-Fi'],
  );
  assert.deepEqual(
    parseNmcliConnections([
      '-evil-conn:eth0:ethernet:activated',
      'GoodConn:-bad0:ethernet:activated',
      'GoodConn:eth0:ethernet:activated',
    ].join('\n')),
    [{ name: 'GoodConn', device: 'eth0', type: 'ethernet' }],
  );
  assert.deepEqual(
    parseResolvectlStatus([
      'Link 2 (-eth0)',
      '  DNS Servers: 192.0.2.1',
      'Link 3 (eth0)',
      '  DNS Servers: 192.0.2.2',
    ].join('\n')),
    [{
      id: 'rc:eth0',
      index: 3,
      name: 'eth0',
      ipv4: { mode: 'manual', servers: ['192.0.2.2'] },
      ipv6: { mode: 'auto', servers: [] },
    }],
  );

  const validSettings = {
    ipv4: { mode: 'manual' as const, servers: ['192.0.2.1'] },
    ipv6: { mode: 'auto' as const, servers: [] },
  };
  const baseAdapter = {
    index: 1,
    ipv4: { mode: 'auto' as const, servers: [] },
    ipv6: { mode: 'auto' as const, servers: [] },
  };

  const mac = new MacDnsBackend();
  mac.read = async () => assert.fail('MacDnsBackend.read must not be called for invalid service name');
  await assert.rejects(
    mac.change({ ...baseAdapter, id: 'mac-dash', name: '-setdnsservers' }, validSettings),
    /Недопустимое имя/,
  );

  const linux = new LinuxDnsBackend();
  linux.read = async () => assert.fail('LinuxDnsBackend.read must not be called for invalid adapter id');
  await assert.rejects(
    linux.change({ ...baseAdapter, id: 'nm:-evil', name: '-evil' }, validSettings),
    /Недопустимое имя/,
  );
  await assert.rejects(
    linux.change({ ...baseAdapter, id: 'rc:-eth0', name: '-eth0' }, validSettings),
    /Недопустимое имя/,
  );
  await assert.rejects(
    linux.change({ ...baseAdapter, id: 'other:eth0', name: 'eth0' }, validSettings),
    /Неизвестный тип/,
  );
});

test('DnsService probe targets include Anthropic, OpenAI, and Gemini hosts', async () => {
  const service = new DnsService({ backend: new FakeDnsBackend(), file: null });
  const probes = await service.test(['192.0.2.53']);
  const hosts = probes.map((p) => p.host).sort();

  assert.deepEqual(hosts, ['api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com']);
  assert.ok(probes.every((p) => p.server === '192.0.2.53' && p.addresses.length > 0));
});

test('DnsService enforces IPv6-unbound single-family safety', async () => {
  const backend = new FakeDnsBackend();
  backend.adapters = [
    {
      id: 'ipv4-only',
      index: 1,
      name: 'Ethernet',
      ipv4: { mode: 'auto', servers: ['192.0.2.53'] },
      ipv6: { mode: 'unknown', servers: [] },
      ipv4Bound: true,
      ipv6Bound: false,
    },
  ];
  const service = new DnsService({ backend, file: null });
  const adapter = (await service.state()).adapters[0];

  await assert.rejects(
    service.change(adapter.id, adapter.revision, {
      ipv4: { mode: 'manual', servers: ['192.0.2.1'] },
      ipv6: { mode: 'manual', servers: ['2001:db8::53'] },
    }),
    /IPv6 отключён/,
  );

  const updated = await service.change(adapter.id, adapter.revision, {
    ipv4: { mode: 'manual', servers: ['192.0.2.1'] },
    ipv6: { mode: 'unknown', servers: [] },
  });
  assert.deepEqual(updated.adapters[0].ipv4, { mode: 'manual', servers: ['192.0.2.1'] });
  assert.deepEqual(updated.adapters[0].ipv6, { mode: 'unknown', servers: [] });
});
