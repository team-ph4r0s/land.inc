# Loaded by dns.ts via -File or dot-sourced in tests. Input is JSON, never executable text.
$Action='lib';$RequestPath=''
for($i=0;$i -lt $args.Count;$i++){
 if($args[$i] -eq '-Action' -and $i+1 -lt $args.Count){$Action=[string]$args[++$i]}
 elseif($args[$i] -eq '-RequestPath' -and $i+1 -lt $args.Count){$RequestPath=[string]$args[++$i]}
}
if($Action -notin @('lib','read','apply')){exit 14}
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$OutputEncoding=[Console]::OutputEncoding

function P($o,[string]$k,$d=$null){
 if($null -eq $o){return $d}
 if($o -is [Collections.IDictionary]){if($o.Contains($k)){return $o[$k]};return $d}
 $p=$o.PSObject.Properties[$k];if($null -ne $p){return $p.Value};$d
}
function Oper($v){if($null -eq $v){return $null};try{[int]$v}catch{$null}}
function BindMap{
 $m=@{}
 try{foreach($b in @(Get-NetAdapterBinding -ComponentID 'ms_tcpip','ms_tcpip6' -EA Stop)){
  $n=[string](P $b 'Name' '');$c=[string](P $b 'ComponentID' '')
  if($n -and $c){$m["$n|$($c.ToLowerInvariant())"]=[bool](P $b 'Enabled' $false)}
 }}catch{}
 $m
}
function IsBound($a,[string]$f,$bm=$null){
 $e=P $a $(if($f -eq 'IPv4'){'ipv4Bound'}else{'ipv6Bound'}) $null
 if($null -ne $e){return [bool]$e}
 $s=P $a $(if($f -eq 'IPv4'){'SupportsIPv4'}else{'SupportsIPv6'}) $null
 if($null -ne $s){return [bool]$s}
 if($bm){
  $n=[string](P $a 'Name' '');$c=if($f -eq 'IPv4'){'ms_tcpip'}else{'ms_tcpip6'}
  if($n -and $bm.ContainsKey("$n|$c")){return [bool]$bm["$n|$c"]}
 }
 $null
}
function Get-LandDnsFamily($adapter,[string]$family,$bound=$null){
 $svc=if($family -eq 'IPv4'){'Tcpip'}else{'Tcpip6'}
 $guid=([string](P $adapter 'InterfaceGuid' '')).Trim('{}')
 $mode='unknown'
 if($guid){
  $key="HKLM:\SYSTEM\CurrentControlSet\Services\$svc\Parameters\Interfaces\{$guid}"
  try{if(Test-Path -LiteralPath $key){
   $v=(Get-Item -LiteralPath $key).GetValue('NameServer')
   $mode=if(($v -join ',').Trim()){'manual'}else{'auto'}
  }}catch{}
 }
 if($bound -eq $false){return @{mode='unknown';servers=@()}}
 $props=P $adapter 'Properties' $null
 if($null -ne $props){
  $exp=if($family -eq 'IPv4'){[Net.Sockets.AddressFamily]::InterNetwork}else{[Net.Sockets.AddressFamily]::InterNetworkV6}
  $a=@(P $props 'DnsAddresses' @()|?{$null -ne $_ -and $_.AddressFamily -eq $exp}|%{$_.ToString()})
  return @{mode=$mode;servers=$a}
 }
 $idx=P $adapter 'ifIndex' $null
 if($null -ne $idx){
  try{
   $rows=@(Get-DnsClientServerAddress -InterfaceIndex $idx -AddressFamily $family -ErrorAction Stop)
   if($rows.Count){
    $l=[Collections.Generic.List[string]]::new()
    foreach($r in $rows){foreach($ip in @(P $r 'ServerAddresses' @())){if($ip){$l.Add([string]$ip)}}}
    return @{mode=$mode;servers=@($l.ToArray())}
   }
  }catch{}
 }
 @{mode='unknown';servers=@()}
}
function Get-LandFallbackAdapters{
 foreach($it in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()){
  try{
   $pr=$it.GetIPProperties()
   $ix=$null;try{$ix=$pr.GetIPv4Properties().Index}catch{}
   if(-not $ix){try{$ix=$pr.GetIPv6Properties().Index}catch{}}
   if($ix -and $ix -gt 0){
    $s4=$false;try{$s4=[bool]$it.Supports([Net.NetworkInformation.NetworkInterfaceComponent]::IPv4)}catch{}
    $s6=$false;try{$s6=[bool]$it.Supports([Net.NetworkInformation.NetworkInterfaceComponent]::IPv6)}catch{}
    $mac='';try{$mac=[string]$it.GetPhysicalAddress().ToString()}catch{}
    $op=$it.OperationalStatus
    @{InterfaceGuid=$it.Id;ifIndex=[int]$ix;Name=[string]$it.Name;InterfaceDescription=[string]$it.Description;Status=[string]$op;MediaConnectionState='';InterfaceOperationalStatus=[string]$op;ifOperStatus=(Oper $op);MacAddress=$mac;HardwareInterface=$false;Properties=$pr;SupportsIPv4=$s4;SupportsIPv6=$s6}
   }
  }catch{}
 }
}
function Get-LandDnsAdapters{
 $map=@{};$src=0;$bm=$null
 try{
  foreach($it in @(Get-NetAdapter -IncludeHidden -ErrorAction Stop)){
   $g=[string](P $it 'InterfaceGuid' '');$i=P $it 'ifIndex' 0
   if($g -and [int]$i -gt 0){$map[$g.Trim('{}')]=$it}
  }
  $src++;$bm=BindMap
 }catch{}
 try{
  foreach($it in @(Get-LandFallbackAdapters)){
   $g=[string](P $it 'InterfaceGuid' '')
   if($g -and -not $map.ContainsKey($g.Trim('{}'))){$map[$g.Trim('{}')]=$it}
  }
  $src++
 }catch{}
 if(-not $src){throw 'Не удалось получить список интерфейсов.'}
 $sorted=@($map.Values|Sort-Object @{E={[bool](P $_ 'HardwareInterface' $false)};Descending=$true},@{E={[int](P $_ 'ifIndex' 0)}})
 return @($sorted|%{
  $a=$_;$b4=IsBound $a 'IPv4' $bm;$b6=IsBound $a 'IPv6' $bm
  $op=Oper (P $a 'ifOperStatus' (P $a 'OperationalStatus' $null))
  $e=@{
   id=([string](P $a 'InterfaceGuid' '')).Trim('{}').ToLowerInvariant()
   index=[int](P $a 'ifIndex' 0)
   name=[string](P $a 'Name' '')
   interfaceDescription=[string](P $a 'InterfaceDescription' '')
   status=[string](P $a 'Status' '')
   mediaConnectionState=[string](P $a 'MediaConnectionState' '')
   interfaceOperationalStatus=[string](P $a 'InterfaceOperationalStatus' '')
   macAddress=[string](P $a 'MacAddress' '')
   physical=[bool](P $a 'HardwareInterface' $false)
   ipv4=Get-LandDnsFamily $a 'IPv4' $b4
   ipv6=Get-LandDnsFamily $a 'IPv6' $b6
  }
  if($null -ne $op){$e.operStatus=$op}
  if($null -ne $b4){$e.ipv4Bound=[bool]$b4}
  if($null -ne $b6){$e.ipv6Bound=[bool]$b6}
  $e
 })
}
function Assert-LandDnsSettings($settings,[string[]]$allow=@()){
 foreach($f in @('ipv4','ipv6')){
  $v=P $settings $f $null;if($null -eq $v){throw 'Нет DNS.'}
  $m=[string](P $v 'mode' '')
  if($m -eq 'unknown' -and $f -in $allow){continue}
  if($m -notin @('auto','manual')){throw 'Неизвестный источник DNS.'}
  $srv=@(P $v 'servers' @())
  if($m -eq 'manual' -and ($srv.Count -lt 1 -or $srv.Count -gt 8)){throw 'Неверное число DNS.'}
  $exp=if($f -eq 'ipv4'){[Net.Sockets.AddressFamily]::InterNetwork}else{[Net.Sockets.AddressFamily]::InterNetworkV6}
  foreach($s in $srv){
   $t=[string]$s;$ip=$null
   if(-not $t -or $t.Contains('%') -or $t -eq '0.0.0.0' -or $t -eq '::' -or -not [ipaddress]::TryParse($t,[ref]$ip) -or $ip.AddressFamily -ne $exp){throw 'Неверный IP.'}
  }
 }
}
function FamDiff($a,$b){
 if($null -eq $a){return $true}
 $ma=[string](P $a 'mode' '');$mb=[string](P $b 'mode' '')
 if($ma -ne $mb){return $true}
 if($mb -eq 'manual'){
  $sa=@(P $a 'servers' @()|%{([ipaddress][string]$_).ToString()}) -join ','
  $sb=@(P $b 'servers' @()|%{([ipaddress][string]$_).ToString()}) -join ','
  return $sa -ne $sb
 }
 $false
}
function Test-LandDnsEqual($actual,$expected){
 foreach($f in @('ipv4','ipv6')){
  $af=P $actual $f $null;$ef=P $expected $f $null
  if($null -eq $af -or $null -eq $ef){return $false}
  if((P $actual "${f}Bound" $null) -eq $false -and [string](P $ef 'mode' '') -ne 'manual'){continue}
  if(FamDiff $af $ef){return $false}
 }
 $true
}
function Invoke-LandDnsNetsh([string[]]$Arguments){
 $null=& "$env:SystemRoot\System32\netsh.exe" @Arguments 2>&1
 if($LASTEXITCODE -ne 0){throw 'Ошибка netsh.'}
}
function Set-LandDnsSettings($adapter,$settings,$before=$null){
 $ub=[Collections.Generic.List[string]]::new()
 foreach($f in @('ipv4','ipv6')){
  if((P $adapter "${f}Bound" $null) -eq $false){
   if([string](P (P $settings $f $null) 'mode' '') -eq 'manual'){throw "UNBOUND:$f"}
   $ub.Add($f)
  }
 }
 $uba=@($ub.ToArray())
 Assert-LandDnsSettings $settings $uba
 $idx=[int](P $adapter 'index' 0)
 foreach($f in @('ipv4','ipv6')){
  if($f -in $uba){continue}
  $v=P $settings $f $null
  if($null -ne $before -and -not (FamDiff (P $before $f $null) $v)){continue}
  $na=@('interface',$f,'set','dnsservers',"name=$idx")
  if([string](P $v 'mode' '') -eq 'auto'){Invoke-LandDnsNetsh ($na+@('source=dhcp'))}
  else{
   $srv=@(P $v 'servers' @())
   Invoke-LandDnsNetsh ($na+@('source=static',"address=$($srv[0])",'validate=no'))
   for($i=1;$i -lt $srv.Count;$i++){Invoke-LandDnsNetsh @('interface',$f,'add','dnsservers',"name=$idx","address=$($srv[$i])","index=$($i+1)",'validate=no')}
  }
 }
 try{Clear-DnsClientCache -ErrorAction SilentlyContinue}catch{}
}
function Invoke-LandDnsChange($request){
 $mx=[Threading.Mutex]::new($false,'Global\land.inc.dns');$lk=$false
 try{
  try{$lk=$mx.WaitOne(0)}catch [Threading.AbandonedMutexException]{$lk=$true}
  if(-not $lk){exit 13}
  Invoke-LandDnsTransaction $request
 }finally{if($lk){$mx.ReleaseMutex()};$mx.Dispose()}
}
function Invoke-LandDnsTransaction($request){
 $before=P $request 'before' $null;$settings=P $request 'settings' $null
 if($null -eq $before -or $null -eq $settings){exit 14}
 $id=[string](P $before 'id' '');$bi=P $before 'index' $null
 if(-not $id -or $null -eq $bi){exit 14}
 $found=@(Get-LandDnsAdapters|?{[string](P $_ 'id' '') -eq $id})
 if($found.Count -ne 1){exit 12}
 $ad=$found[0]
 if([int](P $ad 'index' -1) -ne [int]$bi -or -not (Test-LandDnsEqual $ad $before)){exit 12}
 $uba=@(@('ipv4','ipv6')|?{(P $ad "${_}Bound" $null) -eq $false})
 try{Assert-LandDnsSettings $before $uba;Assert-LandDnsSettings $settings $uba}catch{exit 14}
 foreach($f in $uba){if([string](P (P $settings $f $null) 'mode' '') -eq 'manual'){exit 15}}
 try{
  Set-LandDnsSettings $ad $settings $before
  $af=@(Get-LandDnsAdapters|?{[string](P $_ 'id' '') -eq $id})
  if($af.Count -ne 1 -or -not (Test-LandDnsEqual $af[0] $settings)){throw 'Проверка DNS не пройдена.'}
  exit 0
 }catch{
  if([string]$_.Exception.Message -like 'UNBOUND:*'){exit 15}
  try{
   Set-LandDnsSettings $ad $before $settings
   $af=@(Get-LandDnsAdapters|?{[string](P $_ 'id' '') -eq $id})
   if($af.Count -ne 1 -or -not (Test-LandDnsEqual $af[0] $before)){throw 'Откат DNS не подтверждён.'}
   exit 10
  }catch{exit 11}
 }
}
if($Action -eq 'read'){
 try{ConvertTo-Json -InputObject @(Get-LandDnsAdapters) -Depth 8 -Compress;exit 0}
 catch{[Console]::Error.WriteLine('Не удалось прочитать DNS Windows.');exit 1}
}
if($Action -eq 'apply'){
 try{
  if(-not $RequestPath -or -not (Test-Path -LiteralPath $RequestPath -PathType Leaf)){exit 14}
  $raw=[IO.File]::ReadAllText($RequestPath,[Text.Encoding]::UTF8)
  if(-not $raw -or $raw.Length -gt 65536){exit 14}
  Invoke-LandDnsChange ($raw|ConvertFrom-Json);exit 0
 }catch{[Console]::Error.WriteLine('Не удалось изменить DNS Windows.');exit 1}
}
