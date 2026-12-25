import click
o = click.Option(['--yes/--no', '-/n'] if False else ['-x', '--extra-long'])
from click.formatting import join_options
assert join_options(['--extra', '-x'])[0].startswith('-x'), join_options(['--extra','-x'])
o = click.Option(['-v', '--verbose', 'x'] if False else ['-foo', '--bar'])
assert o.name == 'bar', o.name
