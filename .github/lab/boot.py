import subprocess, socket, json, time, sys, os, shutil
Q=sys.argv[1]; ISO=sys.argv[2]; OUT=sys.argv[3]; variants=sys.argv[4:]
os.makedirs(OUT, exist_ok=True)
code=os.path.join(Q,'share','edk2-x86_64-code.fd')
V={
 'off4':  (['-accel','whpx,kernel-irqchip=off'],'max',4),
 'def4':  (['-accel','whpx'],'max',4),
 'off1':  (['-accel','whpx,kernel-irqchip=off'],'max',1),
 'def1':  (['-accel','whpx'],'max',1),
 'def4host': (['-accel','whpx'],'host',4),
 'def4noHv': (['-accel','whpx'],'max,-hypervisor',4),
 'tcg4':  (['-accel','tcg,thread=multi'],'max',4),
}
class Qmp:
    def __init__(s,port):
        for _ in range(60):
            try: s.s=socket.create_connection(('127.0.0.1',port),2); break
            except OSError: time.sleep(.5)
        s.s.settimeout(20); s.f=s.s.makefile('rw',encoding='utf8'); s.f.readline(); s.x('qmp_capabilities')
    def x(s,c,**a):
        s.f.write(json.dumps({'execute':c,'arguments':a} if a else {'execute':c})+'\n'); s.f.flush()
        while True:
            r=json.loads(s.f.readline())
            if 'event' in r: print('   event',r['event'],r.get('data'),flush=True); continue
            return r.get('return',r)
for i,n in enumerate(variants):
    acc,cpu,smp=V[n]; print('=====',n,flush=True)
    d=os.path.join(OUT,n); os.makedirs(d,exist_ok=True)
    disk=os.path.join(d,'d.qcow2'); port=4500+i
    subprocess.check_call([os.path.join(Q,'qemu-img.exe'),'create','-q','-f','qcow2',disk,'64G'])
    a=[os.path.join(Q,'qemu-system-x86_64.exe'),'-machine','q35',*acc,
     '-drive','if=pflash,format=raw,readonly=on,file='+code,
     '-drive',f'if=none,id=d0,file={disk},format=qcow2,discard=unmap,detect-zeroes=unmap',
     '-device','qemu-xhci,id=xhci','-device','usb-tablet,bus=xhci.0','-device','virtio-serial-pci,id=vser0',
     '-display','none','-qmp',f'tcp:127.0.0.1:{port},server=on,wait=off',
     '-cpu',cpu,'-smp',f'{smp},sockets=1,cores={smp},threads=1','-m','4096',
     '-device','ide-hd,drive=d0,bus=ide.0,rotation_rate=1,bootindex=1','-device','e1000e,netdev=n0','-netdev','user,id=n0',
     '-vga','none','-device','VGA,vgamem_mb=32','-rtc','base=localtime',
     '-drive',f'if=none,id=cd0,media=cdrom,readonly=on,file={ISO}','-device','ide-cd,drive=cd0,bus=ide.1,bootindex=0']
    err=open(os.path.join(d,'err.txt'),'w'); p=subprocess.Popen(a,stderr=err,stdout=err)
    try:
        q=Qmp(port); print('   accel',q.x('query-accelerators'),flush=True); t0=time.time(); k=0
        lim=900 if n.startswith('tcg') else 240
        while time.time()-t0<lim:
            t=time.time()-t0
            if t<45: q.x('send-key',keys=[{'type':'qcode','data':'spc'}]); time.sleep(.7)
            else: time.sleep(5)
            if t>30*k:
                q.x('screendump',filename=os.path.join(d,f'{int(t):04d}.png'),format='png')
                rd=[(b['device'],b['stats']['rd_bytes']>>20) for b in q.x('query-blockstats') if b.get('device')in('cd0','d0')]
                print('   t',int(t),rd,q.x('query-status').get('status'),flush=True); k+=1
        for c in range(smp): print(q.x('human-monitor-command',**{'command-line':f'info registers -c {c}' if False else 'info cpus'})); break
    except Exception as e: print('   FAIL',repr(e),flush=True)
    p.kill(); p.wait(); err.close(); print(open(os.path.join(d,'err.txt')).read()[-2000:],flush=True)
    os.remove(disk)
