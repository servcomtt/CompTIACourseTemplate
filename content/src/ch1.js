'use strict';
// SAMPLE Chapter 1 — How Networks Move Data (objectives 1.1, 1.2). Shows every content field the build understands.
module.exports = {
  topics: [
    {
      title: 'Network Models and Encapsulation',
      paragraphs: [
        `A <strong>network model</strong> splits the job of sending data into layers, so each layer only has to solve one problem. The <strong>OSI model</strong> has seven layers; the simpler <strong>TCP/IP model</strong> has four.`,
        `<ul><li><strong>Application</strong>: the data the user cares about (a web page, an email).</li><li><strong>Transport</strong>: TCP or UDP, which add port numbers so the right program receives the data.</li><li><strong>Internet</strong>: IP, which adds source and destination addresses.</li><li><strong>Link</strong>: Ethernet or Wi-Fi, which moves frames across one physical network.</li></ul>`,
        `<strong>Encapsulation</strong> means each layer wraps the data from the layer above in its own header, like putting a letter in an envelope and then in a parcel.`,
      ],
      keypoint: 'Each layer adds its own header on the way down and removes it on the way up.',
    },
    {
      title: 'IPv4 Addressing and DNS',
      paragraphs: [
        `An <strong>IPv4 address</strong> such as 192.168.1.20 identifies a host. The <strong>subnet mask</strong> (for example 255.255.255.0, or /24) says which part of the address is the network and which part is the host.`,
        `Traffic for another network goes to the <strong>default gateway</strong>, usually a router. <strong>DNS</strong> (Domain Name System) turns names such as example.com into IP addresses.`,
      ],
      keypoint: 'Same network: deliver directly. Different network: send it to the default gateway.',
    },
  ],
  scenarios: [
    ['A user can reach websites by IP address but not by name. Which service is most likely failing?', 'DNS. Name resolution is failing while IP connectivity works.'],
    ['A host can talk to devices on its own subnet but not to the internet. What should you check first?', 'The default gateway setting, because traffic for other networks is sent there.'],
  ],
  labs: [
    {
      type: 'click-match',
      id: 'ch1-lab-ports',
      title: '🎯 Match the Service to its Port',
      instructions: 'Click a card to select it, then click the correct port.',
      categories: ['22', '53', '443'],
      items: [
        { text: 'SSH remote login', category: '22' },
        { text: 'DNS name lookups', category: '53' },
        { text: 'HTTPS web traffic', category: '443' },
      ],
    },
    {
      type: 'click-order',
      id: 'ch1-lab-layers',
      title: '🧠 Order the TCP/IP Layers',
      instructions: 'Order the layers from the one closest to the user to the one closest to the cable.',
      items: ['Application', 'Transport', 'Internet', 'Link'],
      answer: ['Application', 'Transport', 'Internet', 'Link'],
    },
  ],
  flashcards: [
    { term: 'Encapsulation', def: 'Wrapping data from a higher layer in the header of a lower layer before sending it.' },
    { term: 'Subnet mask', def: 'A value that splits an IP address into its network part and its host part.' },
    { term: 'Default gateway', def: 'The router a host sends traffic to when the destination is on another network.' },
    { term: 'DNS', def: 'Domain Name System: translates host names into IP addresses.' },
  ],
  quiz: [
    { q: 'Which layer of the TCP/IP model adds port numbers?', opts: ['Link', 'Internet', 'Transport', 'Application'], ans: 2, topicIdx: 0, exp: 'TCP and UDP work at the transport layer and use ports to reach the right program.' },
    { q: 'Where does a host send a packet whose destination is on a different network?', opts: ['To the DNS server', 'To the default gateway', 'To every host by broadcast', 'Nowhere; it is dropped'], ans: 1, topicIdx: 1, exp: 'The default gateway (a router) forwards traffic to other networks.' },
  ],
  // Practice bank items: q (stem), o (options), a (key letters), e (why the key is right), w (why each wrong option fails).
  practice: [
    {
      q: 'Users report that https://intranet.example.com does not load, but https://10.0.0.15 (the same server) works. Which service should the technician troubleshoot?',
      o: ['DHCP', 'DNS', 'NTP', 'SNMP'],
      a: 'B',
      e: 'The server answers by IP address, so connectivity is fine; only the name lookup fails, and DNS resolves names to addresses.',
      w: { A: 'DHCP hands out addresses; the client already reaches the server by IP.', C: 'NTP keeps clocks in sync and does not resolve names.', D: 'SNMP monitors devices and does not resolve names.' },
    },
    {
      q: 'A firewall must allow encrypted remote command-line administration of Linux servers. Which port should be opened?',
      o: ['TCP 23', 'TCP 22', 'UDP 161', 'TCP 80'],
      a: 'B',
      e: 'SSH (Secure Shell) gives encrypted remote command-line access and listens on TCP port 22.',
      w: { A: 'TCP 23 is Telnet, which sends everything, including passwords, in clear text.', C: 'UDP 161 is SNMP, used for monitoring.', D: 'TCP 80 is unencrypted HTTP web traffic.' },
    },
    {
      q: 'A laptop joins the office Wi-Fi and receives the address 169.254.12.7. Which service most likely failed?',
      o: ['DHCP', 'DNS', 'NAT', 'HTTPS'],
      a: 'A',
      e: 'An address from 169.254.0.0/16 is a self-assigned (APIPA) address, which a client uses when no DHCP server answers.',
      w: { B: 'DNS resolves names; it does not hand out addresses.', C: 'NAT translates addresses at the router; it does not assign them to clients.', D: 'HTTPS is web traffic and plays no part in address assignment.' },
    },
    {
      q: 'Which layer of the TCP/IP model is responsible for moving frames across one physical network?',
      o: ['Application', 'Transport', 'Internet', 'Link'],
      a: 'D',
      e: 'The link layer (Ethernet, Wi-Fi) moves frames between devices on the same physical network.',
      w: { A: 'The application layer carries the user data, such as a web page.', B: 'The transport layer adds ports and, for TCP, reliability.', C: 'The internet layer adds IP addresses and routes between networks.' },
    },
    {
      q: 'Which two protocols are used at the transport layer of the TCP/IP model? (Choose two.)',
      o: ['TCP', 'IP', 'UDP', 'ARP'],
      a: 'AC',
      e: 'TCP (reliable, connection-oriented) and UDP (fast, connectionless) are the two transport-layer protocols.',
      w: { B: 'IP works at the internet layer and handles addressing and routing.', D: 'ARP maps IP addresses to MAC addresses on the local link.' },
    },
  ],
};
