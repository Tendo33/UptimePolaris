ALTER TABLE monitors DROP CONSTRAINT monitors_type_check,
  ADD CONSTRAINT monitors_type_check CHECK (type IN ('http','http_chain','tcp','ssh','rdap','udp','icmp','push','agent','dns','tls','websocket','redis','postgres','mysql','grpc','smtp','imap','mqtt','quic','ntp','stun','socks5','http_proxy','ftp','ftps','sftp','pop3','amqp','ldap','memcached','mongodb','snmp'));
ALTER TABLE agent_probe_jobs DROP CONSTRAINT agent_probe_jobs_probe_type_check,
  ADD CONSTRAINT agent_probe_jobs_probe_type_check CHECK (probe_type IN ('http','tcp','ssh','rdap','udp','icmp','dns','tls','websocket','http_chain','redis','postgres','mysql','grpc','smtp','imap','mqtt','quic','ntp','stun','socks5','http_proxy','ftp','ftps','sftp','pop3','amqp','ldap','memcached','mongodb','snmp'));
