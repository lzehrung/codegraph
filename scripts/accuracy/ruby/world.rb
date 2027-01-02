# frozen_string_literal: true

require_relative "census"
require_relative "blocks"

# Loads one project in this process and keeps what Ruby itself says about it: which module each
# `class` opened, which written name each method came from, and which method each call ran.
class World
  ROOT = "#{ENV.fetch("JUDGE_ROOT", "/work/project")}/"
  # Methods of Module that a class may have replaced.
  INSTANCE_METHOD = Module.instance_method(:instance_method)
  NODE_ID = RubyVM::AbstractSyntaxTree.method(:node_id_for_backtrace_location)
  CONSTANTS_OF = Module.instance_method(:constants)
  CLASS_OF = Kernel.instance_method(:class)
  SINGLETON_CLASS_OF = Kernel.instance_method(:singleton_class)
  # The instances of `modules`. `exact`: no instance of a subclass. `object`: this one object.
  Self = Struct.new(:modules, :exact, :object, :is_object)

  class << self
    attr_accessor :current
  end

  attr_reader :files, :errors, :context_files

  def initialize(files)
    @files = files
    @openings = Hash.new { |hash, key| hash[key] = [] }
    @bodies = {}
    @owners = {}
    @runs = {}
    @seen = {}
    @errors = []
    @methods = {}.compare_by_identity
    @node_calls = {}
    @made_at = {}
    @made_elsewhere = {}
    World.current = self
  end

  def relative(path) = path&.start_with?(ROOT) ? path.byteslice(ROOT.bytesize..) : nil

  # What happens while the project loads
  def record
    points = [
      TracePoint.new(:class) do |point|
        file = relative(point.path)
        @openings[[file, point.lineno]] << [point.self, point.binding] if file
      end,
      TracePoint.new(:b_call) do |point|
        file = relative(point.path)
        ((@runs[[file, point.lineno]] ||= {}.compare_by_identity)[point.self] = true) if file
      end,
      calls
    ]
    points.each(&:enable)
    yield
  ensure
    points.each(&:disable)
  end

  def attempt(what)
    yield
  rescue SystemExit
    nil
  rescue Exception => error # rubocop:disable Lint/RescueException -- a project can raise anything
    @errors << [what, "#{error.class}: #{error.message.to_s.lines.first.to_s.strip[0, 200].gsub(ROOT, "")}",
                error.backtrace.to_a.filter_map { |line| relative(line)&.then { |place| place[/\A[^:]+/] } }.first]
  end

  # A test runner gives each block its own `self`. Two blocks share instance variables if they ran for the same class.
  def blocks
    @block_classes = Hash.new { |hash, key| hash[key] = {} }
    remember = proc do |point|
      file = relative(point.path)
      @block_classes[[file, point.lineno]][CLASS_OF.bind_call(point.self).__id__] = true if file
    end
    TracePoint.new(:b_call, &remember)
  end

  def classes_of_block(context)
    context = context.parent while context && context.kind != :block
    ids = context && @block_classes ? @block_classes[[@context_files[context], context.node.location.start_line]] : nil
    @by_id ||= modules.to_h { |mod| [mod.__id__, mod] }
    ids.to_a.filter_map { |id| @by_id[id] }
  end

  # The project's own tests, in a copy of this process so that what they change is gone afterwards.
  def run_tests(script)
    modules.each(&:__id__) # the same number in the copy
    reader, writer = IO.pipe.each(&:binmode)
    child = fork do
      reader.close
      watch_readers
      calls.enable
      blocks.enable
      attempt("tests") { eval(script, TOPLEVEL_BINDING, "tests") }
      writer.write(Marshal.dump([@seen, @errors, @block_classes.transform_values(&:keys)]))
      writer.close
      $stderr.flush
      Process.exit!(0)
    end
    writer.close
    # Only this judge writes to the pipe.
    @seen, @errors, @block_classes = Marshal.load(reader.read) # rubocop:disable Security/MarshalLoad
    Process.wait(child)
  end

  # A method made by `attr_reader` runs without an event, so the copy gets the same method written out.
  def watch_readers
    $VERBOSE = nil
    @methods.each do |owner, names|
      names.each do |name, list|
        method = own_method(owner, name)
        next unless method && list.any? { |_, site| site.role == "symbol" && site.outer.is_a?(Prism::CallNode) && %i[attr_reader attr_accessor].include?(site.outer.name) }
        next unless method.arity.zero? && !owner.frozen?

        visibility = %i[private protected].find { |each| owner.public_send(:"#{each}_method_defined?", name) } || :public
        owner.class_eval("#{visibility} def #{name} = @#{name}", *method.source_location)
      end
    end
  end

  # Files that Ruby would only read when somebody asks for their constant.
  def load_waiting
    asked = {}
    loop do
      waiting = ObjectSpace.each_object(Module).flat_map do |mod|
        CONSTANTS_OF.bind_call(mod, false).filter_map { |name| [mod, name] if mod.autoload?(name, false)&.start_with?(ROOT) && !asked[[mod.__id__, name]] }
      end
      break if waiting.empty?

      waiting.each do |mod, name|
        asked[[mod.__id__, name]] = true
        attempt("#{mod}::#{name}") { mod.const_get(name, false) }
      end
    end
  end

  def calls
    TracePoint.new(:call) do |point|
      name = point.callee_id
      if (name == :method_added || name == :singleton_method_added) && !point.path.start_with?(__dir__)
        added = point.binding.local_variable_get(point.parameters.first.last)
        owner = name == :method_added ? point.self : point.self.singleton_class
        method_added(owner, added, 2)
      end
      file = relative(point.path)
      if file.nil?
        ran(caller_locations(2, 1)&.first, [:made, point.defined_class.__id__, name], name) if @made_elsewhere[name]
        next
      end
      @block_classes[[file, point.lineno]][CLASS_OF.bind_call(point.self).__id__] = true if @block_classes

      ran(caller_locations(2, 1)&.first, [file, point.lineno, point.method_id], name)
    end
  end

  def ran(from, callee, name)
    file = from && relative(from.absolute_path || from.path)
    return unless file

    key = [file, from.lineno, callee, name]
    node = NODE_ID.call(from)
    (@seen[key] ||= {})[node] ||= from.base_label
  end

  def method_added(owner, name, skip)
    # At this moment Ruby still gives the alias of an inherited method to the class that has the original.
    method = own_method(owner, name) || method_of(owner, name) or return
    list = ((@methods[owner] ||= {})[name] ||= [])
    file = relative(method.source_location&.first)
    line = method.source_location&.last
    if file && (site = definition_at(file, line, name))
      (@owners[site.node] ||= []) << owner
      keep(list, file, site)
      return
    end
    caller_locations(skip, 60).each do |frame|
      file = relative(frame.absolute_path || frame.path) or next
      site = made_by(file, NODE_ID.call(frame), name) or next
      keep(list, file, site)
      if (path = relative(method.source_location&.first))
        @made_at[[path, method.source_location.last, name]] = site
      else
        @made_elsewhere[name] = true
        @made_at[[:made, owner.__id__, name]] = site
      end
      return
    end
  end

  # A second definition in the same file replaces the first one. Which of two files comes last is not written anywhere.
  def keep(list, file, site)
    list.reject! { |other, _| other == file }
    list << [file, site]
  end

  def definition_at(file, line, name)
    text = name.name.delete_suffix("=")
    (@definitions ||= {}).fetch(file) do
      @definitions[file] = (@files[file]&.sites || []).select { |site| site.role == "method" }.group_by { |site| site.node.location.start_line }
    end[line]&.find { |site| site.name == text && site.node.name == name }
  end

  # The symbol that names the method in the call that made it, as in `attr_reader :size` or `alias length size`.
  def made_by(file, node_id, name)
    text = name.name.delete_suffix("=")
    symbols_of(file)[node_id]&.find { |site| made_name(site) == text }
  end

  # `delegate :tier, to: :account, prefix: true` makes `account_tier`.
  def made_name(site)
    call = site.outer
    return site.name unless site.role == "symbol" && call.is_a?(Prism::CallNode) && call.name == :delegate

    pairs = call.arguments.arguments.grep(Prism::KeywordHashNode).flat_map(&:elements).grep(Prism::AssocNode)
    to, prefix = %w[to prefix].map { |key| pairs.find { |pair| pair.key.slice == "#{key}:" }&.value }
    prefix = to if prefix.is_a?(Prism::TrueNode)
    [prefix, *site.name].grep_v(Prism::FalseNode).compact.map { |part| part.is_a?(String) ? part : part.unescaped }.join("_")
  end

  def symbols_of(file)
    @node_calls[file] ||= (@files[file]&.sites || [])
      .select { |site| %i[argument alias label].include?(site.symbol) }.group_by { |site| site.outer.node_id }
  end

  # Symbols that named a method, with the methods.
  def made_symbols
    @made_symbols ||= definitions.flatten(1).reject { |site| site.role == "method" }.to_h { |site| [site, true] }.compare_by_identity
  end

  # Symbols that named a method, with the modules that have it.
  def makers
    @methods.each_with_object({}.compare_by_identity) do |(owner, names), table|
      names.each_value { |list| list.each { |_, site| (table[site] ||= []) << owner if site.role == "symbol" } }
    end
  end

  def owned?(site) = @owners.key?(site.node)

  def definitions = @definitions_of ||= @methods.values.flat_map(&:values).map { |list| list.map(&:last) }.reject(&:empty?)

  # [places of a method, the written method that it overrides]
  def replaced
    @methods.flat_map do |owner, names|
      names.filter_map do |name, list|
        above = own_method(owner, name)&.super_method if list.any?
        # The alias of an inherited method has the original above it, which is no override. A class method `open` has nothing to
        # do with the private `open` of every object.
        next if above.nil? || above.name != name || (above.owner == Kernel && Kernel.private_method_defined?(name) && !name.match?(/\A(initialize|respond_to)/))

        [list.map(&:last), written(above) || :outside]
      end
    end
  end

  # [file, constant] for each file that Rails or another user of Zeitwerk finds by its name.
  def promised
    return [] unless defined?(Zeitwerk::Registry)

    Zeitwerk::Registry.loaders.each.flat_map { |loader| loader.all_expected_cpaths.to_a }
      .filter_map { |path, name| [relative(path), name] if relative(path) }
  end

  # site of each call that ran => the written names of what it ran
  def ran_calls
    result = {}.compare_by_identity
    @seen.each do |(file, _, (to, line, name), called), nodes|
      target = @made_at[to == :made ? [to, line, name] : [to, line, called]] || (definition_at(to, line, name) unless to == :made) or next
      nodes.each do |node, frame|
        site = calling(file, node, called) or next
        # A library function of the same name has called back: `gzip.write` that ends in our `write`.
        next if site.role == "call" && frame == called.name && !within?(site.context, called)

        (result[site] ||= []) << target
      end
    end
    result.each_value { |list| list.uniq!(&:__id__) }
  end

  def within?(context, name)
    context = context.parent while context && context.kind != :def
    context && context.node.name == name
  end

  def calling(file, node, called)
    census = @files[file] or return
    site = census.by_node[node]
    return unless site.is_a?(Census::Site)

    text = called.name.delete_suffix("=")
    return site if site.role == "call" && (site.name == text || (site.name == "new" && called == :initialize))

    @symbol_uses ||= {}
    uses = @symbol_uses[file] ||= census.sites.select { |each| %i[argument block].include?(each.symbol) }.group_by { |each| each.outer.node_id }
    found = uses[node]&.select { |each| each.name == text }
    found.first if found&.one? && (found.first.symbol == :block || Verdicts::OF_SELF.include?(site.node.name))
  end

  # What Ruby says once everything has loaded
  def method_of(mod, name)
    INSTANCE_METHOD.bind_call(mod, name)
  rescue NameError
    nil
  end

  # The method of the module itself, although a prepended one has the same name.
  def own_method(mod, name)
    method = method_of(mod, name)
    method = method.super_method until method.nil? || method.owner.equal?(mod)
    method
  end

  # Written in C, or in Ruby as part of the interpreter.
  def builtin?(method) = method.source_location.nil? || method.source_location.first.start_with?("<internal:")

  def modules = @modules ||= ObjectSpace.each_object(Module).reject(&:singleton_class?)

  # Every module or class whose instances have a project module among their ancestors.
  def users(mod)
    @users ||= begin
      wanted = {}.compare_by_identity
      @openings.each_value { |list| list.each { |opened, _| wanted[opened] = wanted[opened.singleton_class] = [] } }
      @methods.each_key { |owner| wanted[owner] ||= [] }
      modules.each do |each|
        [each, each.singleton_class].each { |user| user.ancestors.each { |ancestor| wanted[ancestor]&.push(user) } }
      end
      wanted
    end
    @users[mod] || []
  end

  # Everything named `name` in any loaded module.
  def named(name)
    @named ||= begin
      table = Hash.new { |hash, key| hash[key] = [] }
      modules.each do |mod|
        [mod, mod.singleton_class].each do |owner|
          (owner.instance_methods(false) + owner.private_instance_methods(false)).each { |each| table[each] << owner }
        end
      end
      table
    end
    @named.fetch(name, []).filter_map { |owner| method_of(owner, name) }
  end

  # The written names of a method: a list, :outside, or nil if the project made it without writing its name.
  def written(method)
    records = @methods[method.owner]
    list = records&.[](method.name) || records&.[](method.original_name)
    return list if list&.any?

    file, line = method.source_location
    # Made by a library, and the project does not write this name.
    file = relative(file) or return :outside
    site = definition_at(file, line, method.original_name)
    site ? [[file, site]] : nil
  end

  # What `name` finds for such a `self`, and what overrides it in a subclass.
  def lookup(who, name)
    @lookups ||= {}
    @lookups[[who.modules.map(&:__id__), who.exact, name]] ||= begin
      found = []
      overrides = []
      who.modules.each do |mod|
        own = method_of(mod, name)
        found << own if own
        next if who.exact

        users(mod).each do |user|
          other = method_of(user, name) or next
          next if own && other.owner == own.owner && other.name == own.name

          (own ? overrides : found) << other
        end
      end
      [found.uniq { |method| [method.owner.__id__, method.name] }, overrides.uniq { |method| [method.owner.__id__, method.name] }]
    end
  end

  def object(value)
    # A proxy can lack every method, `class` included.
    Self.new([SINGLETON_CLASS_OF.bind_call(value)], true, value, true)
  rescue TypeError
    Self.new([CLASS_OF.bind_call(value)], true, value, true)
  end

  def nesting(context)
    context = context.parent until context.nil? || context.kind == :class || context.kind == :program
    return [[], TOPLEVEL_BINDING] if context.nil? || context.kind == :program

    @bodies.fetch(context) do
      scope = opened(context)&.last
      @bodies[context] = [scope&.eval("::Module.nesting"), scope]
    end
  end

  def opened(context)
    node = context.node
    return (@singletons ||= {}.compare_by_identity).fetch(context) { @singletons[context] = singleton(context) } if node.is_a?(Prism::SingletonClassNode)

    line = node.location.start_line
    list = @openings.fetch([@context_files[context], line], [])
    return list.first if list.size < 2

    name = node.constant_path.name.to_s
    list.find { |mod, _| mod.name.to_s.split("::").last == name }
  end

  # Ruby 3.4 reports no event for `class << self`, so its scope is opened once more from the scope around it.
  def singleton(context)
    who = @type.call(context.node.expression, context.parent)
    return unless who&.is_object

    _, outer = nesting(context.parent)
    scope = outer&.eval("proc { |object| class << object; ::Kernel.binding; end }")&.call(who.object)
    [who.object.singleton_class, scope]
  rescue TypeError
    nil
  end

  # `self` where a name stands, or nil if nobody can say.
  def self_of(context)
    (@selves ||= {}.compare_by_identity).fetch(context) { @selves[context] = find_self(context) }
  end

  def find_self(context)
    case context.kind
    when :program then object(TOPLEVEL_BINDING.receiver)
    when :class then opened(context)&.then { |mod, _| object(mod) }
    when :def then @owners[context.node]&.then { |owners| Self.new(owners.uniq, false) }
    else block_self(context)
    end
  end

  def block_self(context)
    ran = ran_while_loading(context)
    return ran if ran

    call = context.call
    return call ? nil : self_of(context.parent) if context.kind == :lambda
    return unless call.is_a?(Prism::CallNode)

    outer = self_of(context.parent)
    if %i[define_method].include?(call.name) && call.receiver.nil?
      return outer&.is_object && Module === outer.object ? Self.new([outer.object], false) : nil
    end
    methods = outer && call.receiver.nil? ? lookup(outer, call.name).flatten : receivers(call, context.parent)
    methods && @blocks.keeps_self?(call.name, methods) ? outer : nil
  end

  def receivers(call, context)
    who = @type.call(call.receiver, context)
    return who if who.nil? && named(call.name).empty?

    name = call.name
    who, name = Self.new([who.object], true), :initialize if name == :new && Class === who&.object
    who ? lookup(who, name).flatten : named(call.name)
  end

  # The class body around some code, or the outermost block if there is none.
  def body(context)
    outermost = nil
    until context.nil? || context.kind == :program
      return context if context.kind == :class

      outermost = context
      context = context.parent
    end
    outermost
  end

  # What `self` is in the nearest code around a block of which that is known. In the body of a class it can be an object of it.
  def around(context)
    context = context.parent until context.nil? || self_of(context)
    who = context && self_of(context)
    return [] unless who

    Module === who.object ? [*who.modules, who.object] : who.modules
  end

  # Code of a class body runs while it loads, and nowhere else.
  def ran_while_loading(context)
    outer = context
    outer = outer.parent while outer && outer.kind != :def
    return if outer

    selves = @runs[[@context_files[context], context.node.location.start_line]]&.keys or return
    same_line = @lines_of_blocks[[@context_files[context], context.node.location.start_line]]
    return if same_line > 1 && selves.size > 1

    Self.new(selves.map { |value| object(value).modules.first }, true, selves.size == 1 ? selves.first : nil, selves.size == 1)
  end

  def prepare(type)
    @type = type
    @blocks = Blocks.new(self)
    @context_files = {}.compare_by_identity
    @lines_of_blocks = Hash.new(0)
    @files.each do |file, census|
      census.contexts.each do |context|
        @context_files[context] = file
        @lines_of_blocks[[file, context.node.location.start_line]] += 1 if %i[block lambda].include?(context.kind)
      end
    end
  end
end

class Module
  private def method_added(name) = World.current&.method_added(self, name, 2)
end

class BasicObject
  private def singleton_method_added(name) = ::World.current&.method_added(::World::SINGLETON_CLASS_OF.bind_call(self), name, 2)
end
