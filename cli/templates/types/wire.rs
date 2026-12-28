// The private module of the file of `alligator types --lang rust`, only the blocks it uses.

//# wire
    use super::*;
    use alligator::Value;

    pub trait Wire: Sized {
        fn write(self) -> Value;
        /// The error is the place and the reason, e.g. `.width: type`. `left` counts what is
        /// left out: fields and last elements that a newer version of the node has added.
        fn read(v: Value, left: &mut usize) -> Result<Self, String>;
    }

    /// Arguments and elements; `None` is left out.
    type Args = Vec<Option<Value>>;

    /// What is left out at the end is not sent; in between it is null.
    fn list(mut args: Args) -> Vec<Value> {
        while let Some(None) = args.last() {
            args.pop();
        }
        args.into_iter().map(|x| x.unwrap_or(Value::Null)).collect()
    }

    /// The node may be another version of itself, or not honest.
    pub fn typed<T: Wire>(place: &str, v: Value) -> Result<T, CallError> {
        T::read(v, &mut 0).map_err(|e| {
            alligator::call_error(alligator::CODE_SCHEMA, Some(&format!("{place}{e}")))
        })
    }

    impl Wire for () {
        fn write(self) -> Value { Value::Null }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> {
            if v == Value::Null { Ok(()) } else { Err(": type".into()) }
        }
    }

//# call
    pub async fn call<T: Wire>(
        node: &NodeRef, peer: Peer<'_>, method: &str, args: Args, options: &ConnectOptions,
    ) -> Result<T, CallError> {
        let args = list(args);
        let v = match peer {
            Peer::Id(id) => alligator::run::node_call(node, id, method, args, options).await?,
            Peer::Service(name, o) => {
                let own = BalanceOptions::default();
                alligator::named_call(node, name, method, args, o.unwrap_or(&own)).await?
            }
        };
        typed("result", v)
    }

//# connect
    async fn connect(
        node: &NodeRef, peer: &PeerId, options: &ConnectOptions,
    ) -> Result<alligator::RpcConn, CallError> {
        alligator::run::node_connect(node, peer, options).await.map_err(|e| {
            alligator::call_error(alligator::CODE_UNREACHABLE, Some(&e.to_string()))
        })
    }

//# notify
    pub async fn notify(
        node: &NodeRef, peer: Peer<'_>, method: &str, args: Args, options: &ConnectOptions,
    ) -> Result<(), CallError> {
        let args = list(args);
        match peer {
            Peer::Id(id) => {
                alligator::notify(&connect(node, id, options).await?, method, args).await
            }
            Peer::Service(name, o) => {
                let (b, own) = (alligator::named_balancer(node, name)?, BalanceOptions::default());
                alligator::balanced_notify(&b, method, args, o.unwrap_or(&own)).await
            }
        }
    }

//# sink
    pub async fn sink<I: Wire, T: Wire>(
        node: &NodeRef, peer: Peer<'_>, method: &str, args: Args,
        input: impl IntoIterator<Item = I>, options: &ConnectOptions,
    ) -> Result<T, CallError> {
        let (args, input) = (list(args), input.into_iter().map(I::write));
        let v = match peer {
            Peer::Id(id) => {
                alligator::sink(&connect(node, id, options).await?, method, args, input).await?
            }
            Peer::Service(name, o) => {
                let (b, own) = (alligator::named_balancer(node, name)?, BalanceOptions::default());
                alligator::balanced_sink(&b, method, args, input, o.unwrap_or(&own)).await?
            }
        };
        typed("result", v)
    }

//# source
    pub async fn source<I, T, O>(
        node: &NodeRef, peer: Peer<'_>, method: &str, args: Args, options: &ConnectOptions,
    ) -> Result<Stream<I, T, O>, CallError> {
        let args = list(args);
        let raw = match peer {
            Peer::Id(id) => {
                alligator::source(&connect(node, id, options).await?, method, args).await?
            }
            Peer::Service(name, o) => {
                let (b, own) = (alligator::named_balancer(node, name)?, BalanceOptions::default());
                alligator::balanced_source(&b, method, args, o.unwrap_or(&own)).await?
            }
        };
        Ok(Stream { raw, types: PhantomData })
    }

//# duplex
    pub async fn duplex<I, T, O>(
        node: &NodeRef, peer: Peer<'_>, method: &str, args: Args, options: &ConnectOptions,
    ) -> Result<Stream<I, T, O>, CallError> {
        let args = list(args);
        let raw = match peer {
            Peer::Id(id) => {
                alligator::duplex(&connect(node, id, options).await?, method, args).await?
            }
            Peer::Service(name, o) => {
                let (b, own) = (alligator::named_balancer(node, name)?, BalanceOptions::default());
                alligator::balanced_duplex(&b, method, args, o.unwrap_or(&own)).await?
            }
        };
        Ok(Stream { raw, types: PhantomData })
    }

//# recv
    pub async fn recv<T: Wire>(s: &alligator::Stream) -> Result<Option<T>, CallError> {
        let Some(v) = alligator::stream_recv(s).await? else { return Ok(None) };
        typed("item", v).map(Some).inspect_err(|_| alligator::stream_cancel(s))
    }

//# push
    pub fn push<T: Wire>(args: &mut Args, x: T) {
        args.push(Some(x.write()));
    }

//# push_opt
    pub fn push_opt<T: Wire>(args: &mut Args, x: Option<T>) {
        args.push(x.map(T::write));
    }

//# Value
    impl Wire for Value {
        fn write(self) -> Value { self }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> { Ok(v) }
    }

//# bool
    impl Wire for bool {
        fn write(self) -> Value { Value::Bool(self) }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> {
            if let Value::Bool(b) = v { Ok(b) } else { Err(": type".into()) }
        }
    }

//# u64
    impl Wire for u64 {
        fn write(self) -> Value { Value::Int(self.into()) }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> {
            let Value::Int(i) = v else { return Err(": type".into()) };
            i.try_into().map_err(|_| ": type".into())
        }
    }

//# i64
    impl Wire for i64 {
        fn write(self) -> Value { Value::Int(self.into()) }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> {
            let Value::Int(i) = v else { return Err(": type".into()) };
            i.try_into().map_err(|_| ": max".into())
        }
    }

//# f64
    /// Also reads integers: a float without a fraction travels as one.
    impl Wire for f64 {
        fn write(self) -> Value { Value::Float(self) }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> {
            match v {
                Value::Float(f) => Ok(f),
                Value::Int(i) => Ok(i as f64),
                _ => Err(": type".into()),
            }
        }
    }

//# String str
    impl Wire for String {
        fn write(self) -> Value { Value::Text(self) }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> {
            if let Value::Text(s) = v { Ok(s) } else { Err(": type".into()) }
        }
    }

//# u8
    impl Wire for Vec<u8> {
        fn write(self) -> Value { Value::Bytes(self) }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> {
            if let Value::Bytes(b) = v { Ok(b) } else { Err(": type".into()) }
        }
    }

//# PeerId
    impl Wire for PeerId {
        fn write(self) -> Value { Value::Bytes(self.0) }
        fn read(v: Value, _: &mut usize) -> Result<Self, String> {
            let Value::Bytes(b) = v else { return Err(": type".into()) };
            alligator::parse_peer_id(&b).map_err(|_| ": type".into())
        }
    }

//# Vec
    impl<T: Wire> Wire for Vec<T> {
        fn write(self) -> Value { Value::Array(self.into_iter().map(T::write).collect()) }
        fn read(v: Value, left: &mut usize) -> Result<Self, String> {
            let Value::Array(a) = v else { return Err(": type".into()) };
            let read = |(i, x)| T::read(x, left).map_err(|e| format!("[{i}]{e}"));
            a.into_iter().enumerate().map(read).collect()
        }
    }

//# MapKey
    impl<T: Wire> Wire for BTreeMap<MapKey, T> {
        fn write(self) -> Value {
            let key = |k| match k {
                MapKey::Int(i) => Value::Int(i),
                MapKey::Text(s) => Value::Text(s),
            };
            Value::Map(self.into_iter().map(|(k, x)| (key(k), x.write())).collect())
        }
        fn read(v: Value, left: &mut usize) -> Result<Self, String> {
            let Value::Map(m) = v else { return Err(": type".into()) };
            let mut out = BTreeMap::new();
            for (k, x) in m {
                let (k, place) = match k {
                    Value::Int(i) => (MapKey::Int(i), format!("[{i}]")),
                    Value::Text(s) => (MapKey::Text(s.clone()), format!(".{s}")),
                    _ => return Err(": type".into()),
                };
                out.insert(k, T::read(x, left).map_err(|e| format!("{place}{e}"))?);
            }
            Ok(out)
        }
    }

//# Option
    /// `None` is null.
    impl<T: Wire> Wire for Option<T> {
        fn write(self) -> Value { self.map_or(Value::Null, T::write) }
        fn read(v: Value, left: &mut usize) -> Result<Self, String> {
            if v == Value::Null { Ok(None) } else { T::read(v, left).map(Some) }
        }
    }

//# put
    fn put<T: Wire>(m: &mut Vec<(Value, Value)>, key: &str, x: T) {
        m.push((Value::Text(key.into()), x.write()));
    }

//# put_opt
    fn put_opt<T: Wire>(m: &mut Vec<(Value, Value)>, key: &str, x: Option<T>) {
        m.extend(x.map(|x| (Value::Text(key.into()), x.write())));
    }

//# form
    /// Takes a form of a union if it fits and leaves out less than the forms before it.
    fn form<T: Wire, U>(best: &mut Option<(U, usize)>, v: &Value, wrap: fn(T) -> U) {
        let mut left = 0;
        let Ok(x) = T::read(v.clone(), &mut left) else { return };
        if best.as_ref().is_none_or(|(_, least)| left < *least) {
            *best = Some((wrap(x), left));
        }
    }

//# fields
    fn fields(v: Value, known: &[&str], left: &mut usize) -> Result<Vec<(Value, Value)>, String> {
        let Value::Map(mut m) = v else { return Err(": type".into()) };
        if !m.iter().all(|(k, _)| matches!(k, Value::Text(_))) { return Err(": type".into()) }
        *left += m.len();
        m.retain(|(k, _)| matches!(k, Value::Text(k) if known.contains(&k.as_str())));
        *left -= m.len();
        Ok(m)
    }

//# field_opt field
    fn field_opt<T: Wire>(
        m: &mut Vec<(Value, Value)>, key: &str, left: &mut usize,
    ) -> Result<Option<T>, String> {
        let at = m.iter().position(|(k, _)| matches!(k, Value::Text(k) if k == key));
        let Some(at) = at else { return Ok(None) };
        T::read(m.swap_remove(at).1, left).map(Some).map_err(|e| format!(".{key}{e}"))
    }

//# field
    fn field<T: Wire>(
        m: &mut Vec<(Value, Value)>, key: &str, left: &mut usize,
    ) -> Result<T, String> {
        field_opt(m, key, left)?.ok_or_else(|| format!(".{key}: missing"))
    }

//# elems
    fn elems(v: Value, known: usize, left: &mut usize) -> Result<Vec<Value>, String> {
        let Value::Array(mut a) = v else { return Err(": type".into()) };
        *left += a.len().saturating_sub(known);
        a.truncate(known);
        Ok(a)
    }

//# elem_opt elem
    fn elem_opt<T: Wire>(
        a: &mut [Value], i: usize, left: &mut usize,
    ) -> Result<Option<T>, String> {
        let Some(x) = a.get_mut(i) else { return Ok(None) };
        let x = std::mem::replace(x, Value::Null);
        T::read(x, left).map(Some).map_err(|e| format!("[{i}]{e}"))
    }

//# elem
    fn elem<T: Wire>(a: &mut [Value], i: usize, left: &mut usize) -> Result<T, String> {
        elem_opt(a, i, left)?.ok_or_else(|| format!("[{i}]: missing"))
    }
